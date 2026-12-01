// The provider lookup: built-in tables (providers.ts) plus one fallback layer
// that reads plugin manifests (docs/plugin-registry.md, step 2). check() and
// the emitters take a registry instead of reaching into PROVIDERS directly, so
// a provider declared by a plugin is as real as a built-in one — and check can
// still prove it implements the capability.
import { PROVIDERS, providerImplements } from './providers.js?v=0f818fc2';
import { scanPlugins } from './plugins.js?v=0f818fc2';
function shortCapability(capability) {
    return capability.includes('.') ? capability.split('.').pop() : capability;
}
function makeRegistry(specs, origin, extraCapabilities, signatures = {}) {
    return {
        specs,
        origin,
        extraCapabilities,
        signatures,
        get(name) {
            return specs[name] ?? null;
        },
        signaturesFor(capability) {
            return signatures[shortCapability(capability)] ?? [];
        },
        names() {
            return Object.keys(specs).sort();
        },
        forCapability(capability) {
            const name = shortCapability(capability);
            return Object.values(specs)
                .filter((spec) => providerImplements(spec, name))
                .map((spec) => spec.name)
                .sort();
        },
    };
}
// A plugin provider is configured, never provisioned: arcod does not know its
// image. Its appEnv is data — ${arg} is the bind's argument, ${host}/${port}
// the resolved address — and secrets are secret names, not values.
export function pluginProviderSpec(provider, args = {}, dir = '') {
    const declarations = provider.args ?? {};
    return {
        name: provider.name,
        capability: provider.capability,
        // The manifest's args map is the allowlist: its keys are exactly what the
        // provider's appEnv may interpolate. No map means no declaration, and
        // check then has nothing to compare a binding against.
        options: provider.args ? Object.keys(provider.args) : undefined,
        external: true,
        requires: Object.keys(declarations),
        secrets: provider.secrets ?? [],
        // The adapter path is relative and validated by the manifest reader; the
        // package directory is what the build needs to copy it.
        runtime: provider.runtime ? { adapter: provider.runtime.adapter, export: provider.runtime.export, dir } : undefined,
        appEnv: ({ host, port, args: bound }) => {
            const values = { host, port: String(port) };
            for (const [key, value] of Object.entries({ ...args, ...bound }))
                values[key] = String(value);
            const out = {};
            for (const [key, template] of Object.entries(provider.appEnv ?? {})) {
                out[key] = String(template).replace(/\$\{([a-z0-9_]+)\}/gi, (_, name) => values[name] ?? '');
            }
            return out;
        },
    };
}
export function registryFromScan(scan) {
    const specs = { ...PROVIDERS };
    const origin = {};
    const extraCapabilities = [];
    const signatures = {};
    for (const plugin of scan.plugins) {
        for (const capability of plugin.capabilities) {
            if (!extraCapabilities.includes(capability.name))
                extraCapabilities.push(capability.name);
            // First declaration wins: two packages cannot silently redefine the
            // methods of one capability name.
            if (capability.signatures && capability.signatures.length > 0 && !signatures[capability.name]) {
                signatures[capability.name] = [...capability.signatures];
            }
        }
        for (const provider of plugin.providers) {
            // Collisions are reported by checkCollisions() and leave the built-in in
            // place; the registry never lets a plugin win silently.
            if (specs[provider.name])
                continue;
            // runtime.adapter is relative to the package directory, not the manifest.
            specs[provider.name] = pluginProviderSpec(provider, {}, plugin.dir);
            origin[provider.name] = plugin.package;
        }
    }
    return makeRegistry(specs, origin, extraCapabilities.sort(), signatures);
}
// One table for the CLI and its tests: a plugin provider is a row like any
// other, with the declaring package in origin. appEnv is sampled with neutral
// arguments, so the row shows keys, never values.
export function providerRows(registry) {
    return registry.names().map((name) => {
        const spec = registry.get(name);
        return {
            origin: registry.origin[name] ?? null,
            capability: spec.capability,
            provider: spec.name,
            image: spec.image ?? '(external)',
            port: spec.port ?? null,
            env: spec.appEnv ? Object.keys(spec.appEnv({ host: 'host', port: spec.port ?? 0, alias: 'service', args: { dsn: 'x' } })).sort() : [],
            oneShot: spec.oneShot === true,
            external: spec.external === true,
            requires: spec.requires ?? [],
            noRuntime: spec.noRuntime ?? null,
            options: spec.options ? [...spec.options].sort() : [],
        };
    });
}
export function builtinRegistry() {
    return makeRegistry({ ...PROVIDERS }, {}, []);
}
let cached = null;
// One scan per working directory per process: check runs many times per
// command, the manifests do not change under it.
export function loadRegistry(cwd = process.cwd()) {
    if (cached && cached.cwd === cwd)
        return cached.registry;
    const registry = registryFromScan(scanPlugins(cwd));
    cached = { cwd, registry };
    return registry;
}
export function resetRegistryCache() {
    cached = null;
}
