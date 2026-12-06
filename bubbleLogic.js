/**
 * Pure JSON serialization, sanitization, and reciprocal relationship helpers
 * for Neon One's "Buddy Bubble" (Field 133, member-generated) and
 * "Secret Bubble" (Field 134, staff-only private connections).
 */

const SECRET_BUBBLE_INVERSES = {
  parent: 'Child',
  child: 'Parent',
  guardian: 'Child',
  caregiver: 'Child',
  grandparent: 'Grandchild',
  grandchild: 'Grandparent',
  mentor: 'Mentee',
  mentee: 'Mentor',
  friend: 'Friend',
  spouse: 'Spouse',
  partner: 'Partner',
  sibling: 'Sibling',
  family: 'Family',
  roommate: 'Roommate',
  coworker: 'Coworker',
  'project partner': 'Project Partner',
  connected: 'Connected',
};

function getReciprocalSecretLabel(label) {
  const clean = String(label || '').trim();
  if (!clean) return 'Connected';
  const mapped = SECRET_BUBBLE_INVERSES[clean.toLowerCase()];
  return mapped || clean;
}

function sanitizeBuddyForNeon(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accountId = String(raw.accountId || '').trim();
  if (!accountId) return null;

  const entry = {
    accountId,
    name: String(raw.name || raw.preferredName || `Account #${accountId}`).trim().slice(0, 120),
  };

  if (raw.preferredName && String(raw.preferredName).trim()) {
    entry.preferredName = String(raw.preferredName).trim().slice(0, 80);
  }
  if (raw.pronouns && String(raw.pronouns).trim()) {
    entry.pronouns = String(raw.pronouns).trim().slice(0, 40);
  }
  if (raw.tapCard && String(raw.tapCard).trim()) {
    entry.tapCard = String(raw.tapCard).trim().slice(0, 64);
  }
  if (typeof raw.level === 'number' && !Number.isNaN(raw.level)) {
    entry.level = raw.level;
  }
  if (raw.levelBadge && String(raw.levelBadge).trim()) {
    entry.levelBadge = String(raw.levelBadge).trim().slice(0, 12);
  }
  if (raw.levelTitle && String(raw.levelTitle).trim()) {
    entry.levelTitle = String(raw.levelTitle).trim().slice(0, 60);
  }
  if (raw.isFavorite === true) {
    entry.isFavorite = true;
  }
  if (Array.isArray(raw.bubbleIds) && raw.bubbleIds.length > 0) {
    entry.bubbleIds = [...new Set(raw.bubbleIds.map((id) => String(id || '').trim()).filter(Boolean))];
  }
  if (raw.addedAt && String(raw.addedAt).trim()) {
    entry.addedAt = String(raw.addedAt).trim();
  }
  if (raw.lastCheeredAt && String(raw.lastCheeredAt).trim()) {
    entry.lastCheeredAt = String(raw.lastCheeredAt).trim();
  }

  return entry;
}

function sanitizeCustomBubbleForNeon(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').trim();
  if (!id || !name) return null;

  const cleanCheckIns = Array.isArray(raw.checkIns)
    ? raw.checkIns
        .filter((c) => c && typeof c === 'object' && c.date)
        .slice(-60)
        .map((c) => ({
          date: String(c.date).trim(),
          checkedInAccountIds: Array.isArray(c.checkedInAccountIds)
            ? [...new Set(c.checkedInAccountIds.map((x) => String(x || '').trim()).filter(Boolean))]
            : [],
          fullPartyBonusAwarded: Boolean(c.fullPartyBonusAwarded),
        }))
    : [];

  return {
    id,
    name: name.slice(0, 80),
    description: String(raw.description || '').trim().slice(0, 240),
    icon: String(raw.icon || '🫧').trim().slice(0, 12),
    ...(raw.color ? { color: String(raw.color).trim().slice(0, 32) } : {}),
    creatorAccountId: String(raw.creatorAccountId || '').trim(),
    adminAccountIds: Array.isArray(raw.adminAccountIds)
      ? [...new Set(raw.adminAccountIds.map((x) => String(x || '').trim()).filter(Boolean))]
      : [],
    memberAccountIds: Array.isArray(raw.memberAccountIds)
      ? [...new Set(raw.memberAccountIds.map((x) => String(x || '').trim()).filter(Boolean))]
      : [],
    buddyBucks: typeof raw.buddyBucks === 'number' && !Number.isNaN(raw.buddyBucks) ? raw.buddyBucks : 0,
    ...(cleanCheckIns.length > 0 ? { checkIns: cleanCheckIns } : {}),
    createdAt: String(raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
  };
}

function parseBuddyBubbleJson(raw) {
  const empty = { v: 1, updatedAt: null, buddies: [], customBubbles: [] };
  if (!raw) return empty;

  let parsed = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return empty;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      return empty;
    }
  } else if (typeof raw === 'object') {
    parsed = raw;
  }

  if (!parsed) return empty;

  // Support legacy bare array of buddies
  if (Array.isArray(parsed)) {
    return {
      v: 1,
      updatedAt: null,
      buddies: parsed.map(sanitizeBuddyForNeon).filter(Boolean),
      customBubbles: [],
    };
  }

  const buddies = Array.isArray(parsed.buddies)
    ? parsed.buddies.map(sanitizeBuddyForNeon).filter(Boolean)
    : [];
  const customBubbles = Array.isArray(parsed.customBubbles)
    ? parsed.customBubbles.map(sanitizeCustomBubbleForNeon).filter(Boolean)
    : [];

  return {
    v: 1,
    updatedAt: parsed.updatedAt || null,
    buddies,
    customBubbles,
  };
}

function serializeBuddyBubbleJson(data) {
  const cleanBuddies = Array.isArray(data?.buddies)
    ? data.buddies.map(sanitizeBuddyForNeon).filter(Boolean)
    : [];
  const cleanGroups = Array.isArray(data?.customBubbles)
    ? data.customBubbles.map(sanitizeCustomBubbleForNeon).filter(Boolean)
    : [];

  // Dedupe buddies by accountId (case-insensitive)
  const seenBuddyIds = new Set();
  const dedupedBuddies = [];
  for (const b of cleanBuddies) {
    const key = b.accountId.toLowerCase();
    if (seenBuddyIds.has(key)) continue;
    seenBuddyIds.add(key);
    dedupedBuddies.push(b);
  }

  // Dedupe custom bubbles by id
  const seenGroupIds = new Set();
  const dedupedGroups = [];
  for (const g of cleanGroups) {
    if (seenGroupIds.has(g.id)) continue;
    seenGroupIds.add(g.id);
    dedupedGroups.push(g);
  }

  return JSON.stringify({
    v: 1,
    updatedAt: data?.updatedAt || new Date().toISOString(),
    buddies: dedupedBuddies,
    customBubbles: dedupedGroups,
  });
}

function mergeBuddyIntoPayload(existingPayload, incomingBuddy, ownerAccountId) {
  const base = parseBuddyBubbleJson(existingPayload);
  const cleanIncoming = sanitizeBuddyForNeon(incomingBuddy);
  if (!cleanIncoming) return base;
  if (ownerAccountId && cleanIncoming.accountId.toLowerCase() === String(ownerAccountId).trim().toLowerCase()) {
    return base;
  }

  const idx = base.buddies.findIndex(
    (b) => b.accountId.toLowerCase() === cleanIncoming.accountId.toLowerCase()
  );

  const nextBuddies = [...base.buddies];
  if (idx >= 0) {
    const mergedBubbleIds = Array.from(
      new Set([...(nextBuddies[idx].bubbleIds || []), ...(cleanIncoming.bubbleIds || [])])
    );
    nextBuddies[idx] = {
      ...nextBuddies[idx],
      ...cleanIncoming,
      // Preserve recipient's own favorite/bubble tags when syncing reciprocal profile updates
      isFavorite: nextBuddies[idx].isFavorite || cleanIncoming.isFavorite || undefined,
      ...(mergedBubbleIds.length > 0 ? { bubbleIds: mergedBubbleIds } : {}),
      addedAt: nextBuddies[idx].addedAt || cleanIncoming.addedAt || new Date().toISOString(),
    };
  } else {
    nextBuddies.unshift({
      ...cleanIncoming,
      addedAt: cleanIncoming.addedAt || new Date().toISOString(),
    });
  }

  return {
    v: 1,
    updatedAt: new Date().toISOString(),
    buddies: nextBuddies,
    customBubbles: base.customBubbles,
  };
}

function customBubbleSignature(group) {
  if (!group) return '';
  const members = Array.isArray(group.memberAccountIds)
    ? [...group.memberAccountIds].map((id) => String(id).trim().toLowerCase()).sort()
    : [];
  const admins = Array.isArray(group.adminAccountIds)
    ? [...group.adminAccountIds].map((id) => String(id).trim().toLowerCase()).sort()
    : [];
  const checkIns = Array.isArray(group.checkIns)
    ? group.checkIns.map((c) => ({
        date: c.date,
        ids: [...(c.checkedInAccountIds || [])].map((x) => String(x).trim().toLowerCase()).sort(),
        bonus: Boolean(c.fullPartyBonusAwarded),
      }))
    : [];
  return JSON.stringify({
    name: group.name || '',
    description: group.description || '',
    icon: group.icon || '',
    color: group.color || '',
    members,
    admins,
    buddyBucks: group.buddyBucks || 0,
    checkIns,
  });
}

function isGroupAdmin(group, accountId) {
  if (!group || !accountId) return false;
  const target = String(accountId).trim().toLowerCase();
  if (String(group.creatorAccountId || '').trim().toLowerCase() === target) return true;
  return Array.isArray(group.adminAccountIds) &&
    group.adminAccountIds.some((id) => String(id || '').trim().toLowerCase() === target);
}

/**
 * Computes reciprocal custom-bubble sync operations across other members when `actorAccountId`
 * creates, edits, adds/removes members, leaves, or deletes custom bubbles.
 *
 * Returns a Map<targetAccountId, { upsertGroups: CustomBubbleGroup[], removeGroupIds: string[] }>.
 */
function computeCustomBubbleSyncOps(previousGroups, nextGroups, actorAccountId) {
  const actorClean = String(actorAccountId || '').trim();
  const actorLower = actorClean.toLowerCase();
  const prevMap = new Map();
  const nextMap = new Map();

  for (const g of Array.isArray(previousGroups) ? previousGroups : []) {
    const clean = sanitizeCustomBubbleForNeon(g);
    if (clean) prevMap.set(clean.id, clean);
  }
  for (const g of Array.isArray(nextGroups) ? nextGroups : []) {
    const clean = sanitizeCustomBubbleForNeon(g);
    if (clean) nextMap.set(clean.id, clean);
  }

  const opsByTarget = new Map();
  const ensureTarget = (rawId) => {
    const cleanId = String(rawId || '').trim();
    if (!cleanId || cleanId.toLowerCase() === actorLower) return null;
    if (!opsByTarget.has(cleanId)) {
      opsByTarget.set(cleanId, { upsertGroups: [], removeGroupIds: [] });
    }
    return opsByTarget.get(cleanId);
  };

  // 1. Created or updated groups
  for (const [groupId, nextGroup] of nextMap.entries()) {
    const prevGroup = prevMap.get(groupId);
    const hasChanged = !prevGroup || customBubbleSignature(prevGroup) !== customBubbleSignature(nextGroup);
    if (!hasChanged) continue;

    // Ensure actor is represented in memberAccountIds if they created/own it and didn't remove themselves
    const nextMembers = Array.isArray(nextGroup.memberAccountIds) ? nextGroup.memberAccountIds : [];
    const nextMemberLowerSet = new Set(nextMembers.map((id) => String(id).trim().toLowerCase()));

    // Upsert this group to every other member currently in the group
    for (const memberId of nextMembers) {
      const target = ensureTarget(memberId);
      if (target) {
        target.upsertGroups.push(nextGroup);
      }
    }

    // If any members were removed from this group, remove the group from their profiles too
    if (prevGroup && Array.isArray(prevGroup.memberAccountIds)) {
      for (const oldMemberId of prevGroup.memberAccountIds) {
        if (!nextMemberLowerSet.has(String(oldMemberId).trim().toLowerCase())) {
          const target = ensureTarget(oldMemberId);
          if (target) {
            target.removeGroupIds.push(groupId);
          }
        }
      }
    }
  }

  // 2. Deleted or left groups (present in prevMap, absent in nextMap)
  for (const [groupId, prevGroup] of prevMap.entries()) {
    if (nextMap.has(groupId)) continue;
    const prevMembers = Array.isArray(prevGroup.memberAccountIds) ? prevGroup.memberAccountIds : [];
    if (isGroupAdmin(prevGroup, actorClean)) {
      // Admin/creator deleted the group -> remove it from all former members
      for (const memberId of prevMembers) {
        const target = ensureTarget(memberId);
        if (target) {
          target.removeGroupIds.push(groupId);
        }
      }
    } else {
      // Regular member left the group -> propagate updated member list (without actor) to remaining members
      const remainingGroup = {
        ...prevGroup,
        memberAccountIds: prevMembers.filter((id) => String(id).trim().toLowerCase() !== actorLower),
        adminAccountIds: (prevGroup.adminAccountIds || []).filter(
          (id) => String(id).trim().toLowerCase() !== actorLower
        ),
        updatedAt: new Date().toISOString(),
      };
      for (const memberId of remainingGroup.memberAccountIds) {
        const target = ensureTarget(memberId);
        if (target) {
          target.upsertGroups.push(remainingGroup);
        }
      }
    }
  }

  return opsByTarget;
}

/**
 * Upserts a custom bubble into a target member's Neon payload, and optionally ensures
 * fellow group members (e.g. the adder + co-members) appear in their buddies list tagged with group.id.
 */
function upsertCustomBubbleInPayload(existingPayload, incomingGroup, ownerAccountId, fellowBuddyProfiles = []) {
  let current = parseBuddyBubbleJson(existingPayload);
  const cleanGroup = sanitizeCustomBubbleForNeon(incomingGroup);
  if (!cleanGroup) return current;

  const ownerClean = String(ownerAccountId || '').trim();
  const ownerLower = ownerClean.toLowerCase();

  // Ensure owner is listed in memberAccountIds
  const hasOwner = cleanGroup.memberAccountIds.some((id) => id.toLowerCase() === ownerLower);
  const normalizedGroup = hasOwner || !ownerClean
    ? cleanGroup
    : { ...cleanGroup, memberAccountIds: [...cleanGroup.memberAccountIds, ownerClean] };

  const nextGroups = [...current.customBubbles];
  const idx = nextGroups.findIndex((g) => g.id === normalizedGroup.id);
  if (idx >= 0) {
    nextGroups[idx] = normalizedGroup;
  } else {
    nextGroups.unshift(normalizedGroup);
  }

  current = {
    v: 1,
    updatedAt: new Date().toISOString(),
    buddies: current.buddies,
    customBubbles: nextGroups,
  };

  // Ensure fellow members (e.g. creator/adder + other group members) are in buddies and tagged with this group ID
  for (const profile of Array.isArray(fellowBuddyProfiles) ? fellowBuddyProfiles : []) {
    if (!profile || !profile.accountId) continue;
    const pId = String(profile.accountId).trim();
    if (!pId || (ownerLower && pId.toLowerCase() === ownerLower)) continue;
    const taggedProfile = {
      ...profile,
      bubbleIds: Array.from(new Set([...(profile.bubbleIds || []), normalizedGroup.id])),
    };
    current = mergeBuddyIntoPayload(current, taggedProfile, ownerClean);
  }

  return current;
}

/**
 * Removes a custom bubble from a target member's Neon payload and strips its ID from buddies[].bubbleIds.
 */
function removeCustomBubbleFromPayload(existingPayload, groupId) {
  const base = parseBuddyBubbleJson(existingPayload);
  const cleanGroupId = String(groupId || '').trim();
  if (!cleanGroupId) return base;

  const nextGroups = base.customBubbles.filter((g) => g.id !== cleanGroupId);
  const nextBuddies = base.buddies.map((b) => {
    if (!Array.isArray(b.bubbleIds) || !b.bubbleIds.includes(cleanGroupId)) return b;
    const remaining = b.bubbleIds.filter((id) => id !== cleanGroupId);
    const copy = { ...b };
    if (remaining.length > 0) {
      copy.bubbleIds = remaining;
    } else {
      delete copy.bubbleIds;
    }
    return copy;
  });

  return {
    v: 1,
    updatedAt: new Date().toISOString(),
    buddies: nextBuddies,
    customBubbles: nextGroups,
  };
}

function sanitizeSecretConnection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accountId = String(raw.accountId || '').trim();
  if (!accountId) return null;

  return {
    accountId,
    name: String(raw.name || `Account #${accountId}`).trim().slice(0, 120),
    label: String(raw.label || 'Connected').trim().slice(0, 50) || 'Connected',
    ...(raw.note && String(raw.note).trim() ? { note: String(raw.note).trim().slice(0, 240) } : {}),
    ...(raw.addedBy && String(raw.addedBy).trim()
      ? { addedBy: String(raw.addedBy).trim().slice(0, 80) }
      : {}),
    addedAt: String(raw.addedAt || new Date().toISOString()),
  };
}

function parseSecretBubbleJson(raw) {
  const empty = { v: 1, updatedAt: null, connections: [] };
  if (!raw) return empty;

  let parsed = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return empty;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      return empty;
    }
  } else if (typeof raw === 'object') {
    parsed = raw;
  }

  if (!parsed) return empty;

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.connections)
    ? parsed.connections
    : [];

  return {
    v: 1,
    updatedAt: parsed.updatedAt || null,
    connections: list.map(sanitizeSecretConnection).filter(Boolean),
  };
}

function serializeSecretBubbleJson(data) {
  const list = Array.isArray(data?.connections)
    ? data.connections.map(sanitizeSecretConnection).filter(Boolean)
    : [];

  const seen = new Set();
  const deduped = [];
  for (const conn of list) {
    const key = conn.accountId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(conn);
  }

  return JSON.stringify({
    v: 1,
    updatedAt: data?.updatedAt || new Date().toISOString(),
    connections: deduped,
  });
}

function upsertSecretConnection(existingPayload, incomingConn, ownerAccountId) {
  const base = parseSecretBubbleJson(existingPayload);
  const clean = sanitizeSecretConnection(incomingConn);
  if (!clean) return base;
  if (ownerAccountId && clean.accountId.toLowerCase() === String(ownerAccountId).trim().toLowerCase()) {
    return base;
  }

  const next = [...base.connections];
  const idx = next.findIndex((c) => c.accountId.toLowerCase() === clean.accountId.toLowerCase());
  if (idx >= 0) {
    next[idx] = {
      ...next[idx],
      ...clean,
      addedAt: next[idx].addedAt || clean.addedAt,
    };
  } else {
    next.unshift(clean);
  }

  return {
    v: 1,
    updatedAt: new Date().toISOString(),
    connections: next,
  };
}

function removeSecretConnection(existingPayload, targetAccountId) {
  const base = parseSecretBubbleJson(existingPayload);
  const targetLower = String(targetAccountId || '').trim().toLowerCase();
  if (!targetLower) return base;

  return {
    v: 1,
    updatedAt: new Date().toISOString(),
    connections: base.connections.filter((c) => c.accountId.toLowerCase() !== targetLower),
  };
}

module.exports = {
  SECRET_BUBBLE_INVERSES,
  getReciprocalSecretLabel,
  sanitizeBuddyForNeon,
  sanitizeCustomBubbleForNeon,
  parseBuddyBubbleJson,
  serializeBuddyBubbleJson,
  mergeBuddyIntoPayload,
  customBubbleSignature,
  computeCustomBubbleSyncOps,
  upsertCustomBubbleInPayload,
  removeCustomBubbleFromPayload,
  sanitizeSecretConnection,
  parseSecretBubbleJson,
  serializeSecretBubbleJson,
  upsertSecretConnection,
  removeSecretConnection,
};
