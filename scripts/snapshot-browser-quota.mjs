/** Set and clear the quota through Chromium's private DevTools pipe. */
export function controlStorageQuota(browser, origin) {
  const commands = browser.stdio[3];
  const responses = browser.stdio[4];
  const pending = new Map();
  let sequence = 0;
  let buffered = '';

  function fail(error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  commands.on('error', fail);
  responses.on('error', fail);
  responses.on('close', () => fail(new Error('Chromium DevTools pipe closed')));
  responses.setEncoding('utf8');
  responses.on('data', data => {
    const frames = (buffered + data).split('\0');
    buffered = frames.pop();
    for (const frame of frames) {
      const message = JSON.parse(frame);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });

  function send(method, params = {}, sessionId) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      commands.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  let sessionId;
  return async quotaSize => {
    if (!sessionId) {
      const { targetInfos } = await send('Target.getTargets');
      const page = targetInfos.find(target => target.type === 'page' && target.url === origin + '/');
      if (!page) throw new Error('Chromium quota benchmark page is missing');
      ({ sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true }));
    }
    await send('Storage.overrideQuotaForOrigin', { origin, quotaSize }, sessionId);
    const { quota, overrideActive } = await send('Storage.getUsageAndQuota', { origin }, sessionId);
    if (quotaSize === undefined ? overrideActive : (!overrideActive || quota !== quotaSize)) {
      throw new Error('Chromium did not apply the requested storage quota state');
    }
    return { quota, overrideActive };
  };
}
