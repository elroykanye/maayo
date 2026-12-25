import { connectChromium } from './chromium-devtools.mjs';

/** Set and clear the quota through Chromium's private DevTools pipe. */
export function controlStorageQuota(browser, origin) {
  const send = connectChromium(browser);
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
