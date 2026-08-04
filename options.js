const DEFAULT_TAGS = ["ntr", "寝取られ", "寝取る", "ネトラレ", "ネトリ", "寝取り", "netorare", "netori", "cuckold", "cuckolding", "cuckquean", "cuckoldry", "wife_sharing", "cheating", "infidelity", "adultery", "bukkake", "ぶっかけ", "ぶっかけ射精", "bbc", "bbk", "blacked", "queen_of_spades_symbol", "spade", "humiliation", "interracial", "interraciak", "qos", "tattoo", "zoohentai", "zoophilia", "bestiality", "interspecies_mating", "interspecies", "異種姦", "獣姦", "馬姦", "犬姦", "intercourse_with_horse", "intercourse_with_dog", "animal_sex", "monsterfucking", "monster_sex", "hilichurl", "slave", "slavery", "corruption", "corrupted", "mind_control"];
const PIXAI_DENY_TAGS = ["netorare", "cheating_(relationship)", "bukkake", "bestiality", "interspecies", "slave", "corruption", "mind_control", "tattoo", "interracial", "queen_of_spades_symbol", "ace_of_spades", "spade_(shape)", "spade_hair_ornament", "humiliation", "hilichurl_(genshin_impact)"];
const tags = document.querySelector("#tags");
const status = document.querySelector("#status");
const statIds = ["total", "metadata", "ai", "mute"];
const knownTag = document.querySelector("#known-tag");
const knownTags = document.querySelector("#known-tags");
const tagPickerStatus = document.querySelector("#tag-picker-status");

function parse(value) {
  return [...new Set(value.split(/\r?\n/).map(canonicalTag).filter(Boolean))];
}

function canonicalTag(tag) {
  const value = tag.trim();
  // PixAI/Danbooru machine tags are snake_case. Keep Japanese Pixiv tags as
  // written, but make an entered English multiword tag match PixAI exactly.
  return /^[\x00-\x7f]+$/.test(value) ? value.toLocaleLowerCase().replace(/\s+/g, "_") : value;
}

async function load() {
  const saved = await browser.storage.local.get(["blockedTags", "cleanerStats"]);
  tags.value = (saved.blockedTags?.length ? saved.blockedTags : DEFAULT_TAGS).map(canonicalTag).join("\n");
  renderStats(saved.cleanerStats);
}

function renderStats(stats = {}) {
  for (const key of statIds) {
    document.querySelector(`#stat-${key}`).textContent = Number(stats[key] || 0).toLocaleString();
  }
}

async function loadKnownTags() {
  try {
    const response = await fetch("http://127.0.0.1:8766/tags");
    if (!response.ok) throw new Error(String(response.status));
    const modelTags = await response.json();
    const fragment = document.createDocumentFragment();
    for (const tag of modelTags) {
      const option = document.createElement("option");
      option.value = tag;
      fragment.append(option);
    }
    knownTags.replaceChildren(fragment);
    tagPickerStatus.value = `${modelTags.length.toLocaleString()} тегов загружено локально`;
  } catch {
    tagPickerStatus.value = "Локальный PixAI-сервис недоступен";
  }
}

document.querySelector("#save").addEventListener("click", async () => {
  await browser.storage.local.set({ blockedTags: parse(tags.value) });
  status.value = "Сохранено";
  setTimeout(() => { status.value = ""; }, 1800);
});

document.querySelector("#reset").addEventListener("click", () => {
  tags.value = DEFAULT_TAGS.join("\n");
});

document.querySelector("#clear-stats").addEventListener("click", async () => {
  await browser.storage.local.set({ cleanerStats: {} });
  renderStats();
});

document.querySelector("#add-known-tag").addEventListener("click", () => {
  const tag = knownTag.value.trim();
  if (!tag) return;
  const values = parse(tags.value);
  if (!values.some((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase())) values.push(tag);
  tags.value = values.join("\n");
  knownTag.value = "";
  tagPickerStatus.value = "Добавлено в список — нажми «Сохранить».";
});

document.querySelector("#add-pixai-deny-tags").addEventListener("click", () => {
  const values = parse(tags.value);
  const existing = new Set(values.map((value) => value.toLocaleLowerCase()));
  for (const tag of PIXAI_DENY_TAGS) {
    if (!existing.has(tag.toLocaleLowerCase())) values.push(tag);
  }
  tags.value = values.join("\n");
  tagPickerStatus.value = "Добавлен готовый PixAI deny-list — нажми «Сохранить».";
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.cleanerStats) renderStats(changes.cleanerStats.newValue);
});

Promise.all([load(), loadKnownTags()]).catch(console.error);
