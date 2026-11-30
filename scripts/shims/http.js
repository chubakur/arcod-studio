const unavailable = () => {
  throw new Error('node:http is not available in the browser');
};
export const createServer = unavailable;
export default { createServer };
