(() => {
  "use strict";

  const DEFAULT_TAGS = [
    "ntr",
    "寝取られ",
    "寝取る",
    "ネトラレ",
    "ネトリ",
    "寝取り",
    "netorare",
    "netori",
    "cuckold",
    "cuckolding",
    "cuckquean",
    "cuckoldry",
    "wife_sharing",
    "cheating",
    "infidelity",
    "adultery",
    "bukkake",
    "ぶっかけ",
    "ぶっかけ射精",
    "BBC",
    "BBK",
    "Blacked",
    "queen_of_spades_symbol",
    "spade",
    "humiliation",
    "interracial",
    "interraciak",
    "QOS",
    "tattoo",
    "zoohentai",
    "zoophilia",
    "bestiality",
    "interspecies_mating",
    "interspecies",
    "異種姦",
    "獣姦",
    "馬姦",
    "犬姦",
    "intercourse_with_horse",
    "intercourse_with_dog",
    "animal_sex",
    "monsterfucking",
    "monster_sex",
    "hilichurl",
    "slave",
    "slavery",
    "corruption",
    "corrupted",
    "mind_control"
  ];
  const storage = browser.storage.local;
  let blockedTags = new Set();
  let scanQueued = false;
  const AI_ENDPOINT = "http://127.0.0.1:8766/classify";
  // Keep enough requests in flight for the local server to coalesce them into
  // real CUDA batches of eight thumbnails.
  const AI_MAX_CONCURRENT = 16;
  const aiQueue = [];
  const aiByImageUrl = new Map();
  let activeAiRequests = 0;
  const THUMBNAIL_LINK_SELECTOR = 'a[data-ga4-label="thumbnail_link"][href*="/artworks/"]';
  const ARTWORK_LINK_SELECTOR = 'a[href*="/artworks/"]';
  const DETAIL_IMAGE_LINK_SELECTOR = 'a[href*="i.pximg.net/img-original/"]';
  const USER_ICON_LINK_SELECTOR = 'a[data-ga4-label="user_icon_link"][href*="/users/"]';
  const CARD_CANDIDATE_SELECTOR = `div[data-ga4-label="thumbnail"], [data-testid="artwork-card"], [data-testid="thumbnail"], ${THUMBNAIL_LINK_SELECTOR}, ${ARTWORK_LINK_SELECTOR}`;
  // Use the URL fragment, never a Pixiv query parameter: Pixiv validates some
  // page URLs and rejects unknown query parameters with "Invalid request".
  const debugEnabled = location.hash.includes("pixiv-cleaner-debug");
  const debug = { cards: 0, scans: 0, hidden: 0, pending: 0, approved: 0, errors: 0 };
  let blockedTotal = 0;
  let counterPageUrl = location.href;

  function resetPageCounterIfNavigated() {
    if (location.href === counterPageUrl) return;
    counterPageUrl = location.href;
    debug.hidden = 0;
  }

  function updateCounter() {
    if (!document.body) return;
    let counter = document.querySelector("#pixiv-cleaner-counter");
    if (!counter) {
      counter = document.createElement("output");
      counter.id = "pixiv-cleaner-counter";
      counter.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483646;padding:7px 10px;border:1px solid #ffffff22;border-radius:999px;background:#18191ddd;color:#f5f7fa;font:12px/1.2 system-ui,sans-serif;box-shadow:0 2px 10px #0008;pointer-events:none";
      document.body.append(counter);
    }
    counter.textContent = `На этой странице скрыто: ${debug.hidden}`;
  }

  function updateDebug() {
    if (!debugEnabled) return;
    // At document_start the body has not necessarily been created yet.
    if (!document.body) return;
    let panel = document.querySelector("#pixiv-cleaner-debug");
    if (!panel) {
      panel = document.createElement("output");
      panel.id = "pixiv-cleaner-debug";
      panel.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:8px 10px;border-radius:7px;background:#111d;color:#8ee5a4;font:12px/1.4 monospace;box-shadow:0 2px 12px #0008";
      document.body.append(panel);
    }
    panel.textContent = `Pixiv Cleaner active | cards ${debug.cards} | hidden ${debug.hidden} | pending ${debug.pending} | approved ${debug.approved} | scans ${debug.scans} | errors ${debug.errors}`;
  }

  // PixAI/Danbooru emits tags with underscores while Pixiv usually renders
  // the same words with spaces.
  const normalise = (value) => value.trim().replace(/_/g, " ").replace(/\s+/g, " ").toLocaleLowerCase();

  function makeTagSet(raw) {
    const values = Array.isArray(raw) && raw.length ? raw : DEFAULT_TAGS;
    return new Set(values.map(normalise).filter(Boolean));
  }

  function matchedTag(text) {
    const value = normalise(text);
    if (!value) return null;
    for (const tag of blockedTags) {
      // Pixiv often renders exact tags as isolated links. Substring matching also
      // catches title/alt metadata where the tag is combined with other text.
      if (value === tag || value.includes(tag)) return tag;
    }
    return null;
  }

  function tagMatches(text) {
    return Boolean(matchedTag(text));
    return false;
  }

  function isPixivMutePlaceholder(card) {
    const visibleText = cardMetadata(card);
    // Pixiv uses different wording depending on the selected site language.
    return /\b(hidden|muted|mute)\b|非表示|ミュート/i.test(visibleText);
  }

  function cardMetadata(card) {
    return [
      card.textContent,
      card.getAttribute("aria-label"),
      card.getAttribute("title"),
      ...[...card.querySelectorAll("img")].map((image) => image.alt),
      ...[...card.querySelectorAll("[aria-label]")].map((element) => element.getAttribute("aria-label")),
      ...[...card.querySelectorAll("[title]")].map((element) => element.getAttribute("title"))
    ].filter(Boolean).join(" ");
  }

  function findCard(node) {
    const gridCard = node.closest(
      // Do not fall back to generic article/main/list containers: Pixiv uses
      // those for its React application shell as well as for real cards.
      'div[data-ga4-label="thumbnail"], [data-testid="artwork-card"], [data-testid="thumbnail"]'
    );
    if (gridCard) return gridCard;

    const link = node.matches?.(THUMBNAIL_LINK_SELECTOR) ? node : node.closest?.(THUMBNAIL_LINK_SELECTOR) || node.querySelector?.(THUMBNAIL_LINK_SELECTOR);
    let card = link?.closest('div[width][height]');
    if (card) {
      // Pixiv wraps compact thumbnails in one or more otherwise empty cells.
      // Remove that entire cell, stopping before the carousel/list that owns
      // several artwork links, so the layout does not retain a gap.
      while (card.parentElement?.querySelectorAll(THUMBNAIL_LINK_SELECTOR).length === 1) {
        card = card.parentElement;
      }
      return card;
    }

    // User-search results use <li> cards, each with a profile icon and a row
    // of artwork previews. This guard prevents generic list items elsewhere
    // in Pixiv from ever being treated as removable cards.
    const artworkLink = node.matches?.(ARTWORK_LINK_SELECTOR) ? node : node.closest?.(ARTWORK_LINK_SELECTOR) || node.querySelector?.(ARTWORK_LINK_SELECTOR);
    const userResult = artworkLink?.closest("li");
    return userResult?.querySelector(USER_ICON_LINK_SELECTOR) ? userResult : null;
  }

  function isArtworkLink(node) {
    return node.matches?.('a[href*="/artworks/"]') || Boolean(node.querySelector?.('a[href*="/artworks/"]'));
  }

  function hideCard(card, reason = "metadata", tag = null) {
    if (!card || card.dataset.pixivCleanerHidden === "true") return;
    delete card.dataset.pixivCleanerPending;
    card.dataset.pixivCleanerHidden = "true";
    // Pixiv owns these nodes with React. Detaching them causes its next render
    // to fail, while display:none removes the card and its layout space safely.
    card.style.setProperty("display", "none", "important");
    debug.hidden += 1;
    blockedTotal += 1;
    updateCounter();
    console.info("[Pixiv Cleaner] blocked", { reason, tag, page: location.href });
    browser.runtime.sendMessage({ type: "pixivCleanerHidden", reason }).catch(async () => {
      // Fallback for browsers that suspend the MV3 background context.
      const { cleanerStats = {} } = await storage.get("cleanerStats");
      const stats = { ...cleanerStats, total: Number(cleanerStats.total || 0) + 1 };
      stats[reason === "ai" ? "ai" : reason === "mute" ? "mute" : "metadata"] = Number(stats[reason === "ai" ? "ai" : reason === "mute" ? "mute" : "metadata"] || 0) + 1;
      await storage.set({ cleanerStats: stats });
    }).catch(() => {});
    updateDebug();
  }

  function approveCard(card) {
    if (!card || card.dataset.pixivCleanerApproved === "true") return;
    delete card.dataset.pixivCleanerPending;
    card.dataset.pixivCleanerApproved = "true";
    for (const link of card.querySelectorAll(THUMBNAIL_LINK_SELECTOR)) {
      link.dataset.pixivCleanerApproved = "true";
    }
    debug.approved += 1;
    updateDebug();
  }

  async function classifyImage(url) {
    if (!aiByImageUrl.has(url)) {
      aiByImageUrl.set(url, (async () => {
        // Content scripts inherit Pixiv's CORS restrictions.  The extension
        // background has the explicit i.pximg.net host permission and can
        // read the same thumbnail without hitting Pixiv's JSON/API endpoints.
        const image = await browser.runtime.sendMessage({
          type: "pixivCleanerFetchImage",
          url,
          referrer: `${location.origin}/`
        });
        const response = await fetch(AI_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image, blocked_tags: [...blockedTags] })
        });
        if (!response.ok) throw new Error(`AI service failed: ${response.status}`);
        return response.json();
      })());
    }
    return aiByImageUrl.get(url);
  }

  function imageUrls(card) {
    return [...new Set([...card.querySelectorAll("img")]
      // `src` is Pixiv's card-sized URL.  `currentSrc` can be a much larger
      // responsive variant, which is wasteful for a tagger that resizes every
      // input to 448px anyway.
      .map((image) => image.src || image.currentSrc || image.dataset.src)
      .filter((url) => /^https:\/\/i\.pximg\.net\//.test(url))
      .map((url) => url.replace(
        "https://i.pximg.net/img-master/",
        "https://i.pximg.net/c/250x250_80_a2/img-master/"
      )))];
  }

  function runAiQueue() {
    while (activeAiRequests < AI_MAX_CONCURRENT && aiQueue.length) {
      const card = aiQueue.shift();
      activeAiRequests += 1;
      (async () => {
        try {
          const urls = imageUrls(card);
          if (!urls.length) {
            delete card.dataset.pixivCleanerPending;
            return;
          }
          for (const url of urls) {
            const result = await classifyImage(url);
            const tag = matchedTag([...(result.tags || []), ...(result.characters || []), ...(result.ips || [])].join(" "));
            if (tag) {
              hideCard(card, "ai", tag);
              return;
            }
          }
          approveCard(card);
        } catch (error) {
          // Do not leave Pixiv blank when the local companion is unavailable.
          // The card remains eligible for a later scan/retry.
          delete card.dataset.pixivCleanerPending;
          debug.errors += 1;
          console.warn("[Pixiv Cleaner] AI analysis unavailable", error);
          updateDebug();
        } finally {
          debug.pending -= 1;
          activeAiRequests -= 1;
          updateDebug();
          runAiQueue();
        }
      })();
    }
  }

  function analyseCard(card) {
    if (card.dataset.pixivCleanerHidden === "true" || card.dataset.pixivCleanerApproved === "true" || card.dataset.pixivCleanerPending === "true") return;
    const mute = isPixivMutePlaceholder(card);
    const tag = matchedTag(cardMetadata(card));
    if (mute || tag) {
      hideCard(card, mute ? "mute" : "metadata", tag);
      return;
    }
    card.dataset.pixivCleanerPending = "true";
    debug.pending += 1;
    aiQueue.push(card);
    updateDebug();
    runAiQueue();
  }

  function scan(root = document) {
    if (!blockedTags.size) return;
    resetPageCounterIfNavigated();
    debug.scans += 1;
    debug.cards = 0;
    const candidates = root.querySelectorAll?.(
      CARD_CANDIDATE_SELECTOR
    ) ?? [];
    const scannedCards = new Set();

    for (const candidate of candidates) {
      const card = findCard(candidate);
      if (!card || scannedCards.has(card) || !isArtworkLink(card)) continue;
      scannedCards.add(card);
      debug.cards += 1;
      analyseCard(card);
    }

    // An individual artwork page does not contain an /artworks/ thumbnail
    // card: its displayed image links directly to img-original on pximg.
    // Analyse its figure with the same queue used for search/grid cards.
    for (const link of root.querySelectorAll?.(DETAIL_IMAGE_LINK_SELECTOR) ?? []) {
      const artwork = link.closest("figure") || link.parentElement;
      if (artwork) analyseCard(artwork);
    }
    updateDebug();

  }

  function queueScan() {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scan();
    });
  }

  async function start() {
    const { blockedTags: savedTags, cleanerStats = {} } = await storage.get(["blockedTags", "cleanerStats"]);
    blockedTags = makeTagSet(savedTags);
    blockedTotal = Number(cleanerStats.total || 0);
    updateCounter();
    updateDebug();
    scan();

    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        const hasArtworkCard = mutation.type === "attributes"
          ? Boolean(findCard(mutation.target) || mutation.target.closest?.("figure")?.querySelector(DETAIL_IMAGE_LINK_SELECTOR))
          : [...mutation.addedNodes].some((node) =>
            node.matches?.(CARD_CANDIDATE_SELECTOR) || node.querySelector?.(CARD_CANDIDATE_SELECTOR) ||
            node.matches?.(DETAIL_IMAGE_LINK_SELECTOR) || node.querySelector?.(DETAIL_IMAGE_LINK_SELECTOR)
          );
        if (hasArtworkCard) {
          queueScan();
          break;
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "data-src"] });

    storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.blockedTags) {
        blockedTags = makeTagSet(changes.blockedTags.newValue);
        queueScan();
      }
      if (area === "local" && changes.cleanerStats) {
        blockedTotal = Number(changes.cleanerStats.newValue?.total || 0);
        updateCounter();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => start().catch(console.error), { once: true });
  } else {
    start().catch(console.error);
  }
})();
