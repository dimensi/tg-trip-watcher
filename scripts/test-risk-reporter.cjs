module.exports = async function* (events) {
  for await (const { type, data } of events) {
    if (type === 'test:complete' || type === 'test:summary') {
      yield JSON.stringify({ type, data }) + '\n';
    }
  }
};
