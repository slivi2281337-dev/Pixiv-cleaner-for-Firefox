const storage = browser.storage.local;
let statsWrite = Promise.resolve();

browser.action.onClicked.addListener(() => browser.runtime.openOptionsPage());

async function updateBadge(stats = {}) {
  const total = Number(stats.total || 0);
  await browser.action.setBadgeBackgroundColor({ color: "#b42318" });
  await browser.action.setBadgeText({ text: total ? (total > 999 ? "999+" : String(total)) : "" });
  await browser.action.setTitle({ title: total ? `Pixiv Cleaner: скрыто ${total}` : "Pixiv Cleaner" });
}

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "pixivCleanerFetchImage") {
    return fetch(message.url, {
      credentials: "omit",
      // Pixiv's image CDN intentionally denies hot-linking without a Pixiv
      // referer.  This is still a local read of the displayed thumbnail.
      referrer: message.referrer || "https://www.pixiv.net/",
      referrerPolicy: "strict-origin"
    }).then(async (response) => {
      if (!response.ok) throw new Error(`thumbnail fetch failed: ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      const chunkSize = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
      }
      return btoa(binary);
    });
  }

  if (message?.type !== "pixivCleanerHidden") return undefined;

  statsWrite = statsWrite.then(async () => {
    const { cleanerStats = {} } = await storage.get("cleanerStats");
    const stats = {
      total: Number(cleanerStats.total || 0) + 1,
      metadata: Number(cleanerStats.metadata || 0),
      ai: Number(cleanerStats.ai || 0),
      mute: Number(cleanerStats.mute || 0),
      updatedAt: Date.now()
    };
    if (message.reason === "ai") stats.ai += 1;
    else if (message.reason === "mute") stats.mute += 1;
    else stats.metadata += 1;
    await storage.set({ cleanerStats: stats });
    await updateBadge(stats);
    return stats;
  });

  return statsWrite;
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.cleanerStats) updateBadge(changes.cleanerStats.newValue).catch(() => {});
});

storage.get("cleanerStats").then(({ cleanerStats }) => updateBadge(cleanerStats)).catch(() => {});
