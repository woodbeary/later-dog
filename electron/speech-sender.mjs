export function speechSender(channel, handler, { isLocal, isCloudPage }) {
  return (event, ...args) => {
    if (!isLocal(event) && !isCloudPage(event)) throw new Error(`${channel} is only available in this app's window`);
    return handler(event, ...args);
  };
}
