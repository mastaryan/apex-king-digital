"use strict";

// Shared join blacklist for the QWB and GLP bots. The Global Net
// blacklist BadBot (@PepBadBot) uses is not publicly accessible —
// no API, list, or docs (checked Dec 19, 2026) — so this is our own
// list, seeded with accounts BadBot has banned elsewhere for Global
// Net listing. Match by numeric user ID only; usernames can change
// hands. Add entries here and both bots enforce on join + startup.
const BLACKLISTED_USERS = [
  {
    id: 8067287616,
    username: "Pep4Res",
    reason: "Global Net blacklist — spam in main QWB group Dec 19, 2026; BadBot-banned in Source Depot / HEAD'S SPACE / Anabolic AtlaS",
  },
];

function blacklistEntry(user) {
  const id = Number(user?.id);
  if (!id) return null;
  return BLACKLISTED_USERS.find((e) => e.id === id) || null;
}

module.exports = { BLACKLISTED_USERS, blacklistEntry };
