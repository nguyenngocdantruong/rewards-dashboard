'use strict';

// All balances belong to independent account wallets. Nothing here executes a redemption.
const DEFAULTS = Object.freeze({
  basicRewardCost: 3000,
  premiumRewardCost: 5400,
  rewardDurationDays: 3,
  averageDailyPoints: 150,
  currentRewardExpiresAt: null,
});

const EPS = 1e-7;
const DAY_MS = 86400000;
const sum = values => values.reduce((a, b) => a + b, 0);

function validate(input = {}) {
  const config = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) config[key] = input[key] ?? fallback;
  for (const [key, min, max] of [
    ['basicRewardCost', 1, 1e9],
    ['premiumRewardCost', 1, 1e9],
    ['rewardDurationDays', 1, 365],
    ['averageDailyPoints', 0, 1e9],
  ]) {
    if (!Number.isSafeInteger(config[key]) || config[key] < min || config[key] > max) {
      throw Error(`${key}: nhập số nguyên từ ${min} đến ${max}.`);
    }
  }
  if (config.premiumRewardCost < config.basicRewardCost) {
    throw Error('Giá cao cấp phải lớn hơn hoặc bằng giá thường.');
  }
  if (config.currentRewardExpiresAt !== null && !Number.isFinite(Date.parse(config.currentRewardExpiresAt))) {
    throw Error('Thời điểm quà hiện tại hết hạn không hợp lệ.');
  }
  return config;
}

function accrue(balances, rate, days) {
  return balances.map(balance => balance + rate * days);
}

function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] > values[best] + EPS) best = i;
  }
  return best;
}

// Necessary and sufficient check for an immediate M-wallet round-robin stable cycle:
// 1. Financial condition: M * R * D >= B (each wallet earns E = M * R * D >= B per round of T = M * D).
// 2. Round feasibility: there is a permutation pi of {0..M-1} with b[pi(p)] + p * R * D >= B for all p.
// Because B - p * R * D is non-increasing in p, such a permutation exists iff the descending order works.
// After one full round, every wallet's balance increases by E - B >= 0, so the round repeats indefinitely.
function findStableCycle(balances, config) {
  const m = balances.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const cost = config.basicRewardCost;
  if (!m || m * gain + EPS < cost) return null;
  const order = balances.map((_, i) => i).sort((a, b) => (balances[b] - balances[a]) || (a - b));
  for (let p = 0; p < m; p++) {
    if (balances[order[p]] + p * gain + EPS < cost) return null;
  }
  return {order, periodDays: m * config.rewardDurationDays, gainPerWallet: m * gain};
}

// Check whether basic rewards can be maintained indefinitely without support from `balances`.
// Uses Greedy (highest balance first) for at most M cycles to reach a state admitting a stable cycle.
// Proof of equivalence under uniform income R:
// - If M * R * D < B, no infinite zero-support basic schedule exists.
// - If M * R * D >= B and Greedy runs M cycles without shortage, each wallet i's last redemption
//   t_i in {-1, 0, ..., M-1} is distinct for t_i >= 0. Sorting by t_i ascending guarantees that at
//   position p of the next round, b_i(M) + p*g >= (M - t_i + p)*g >= M*g >= B, so findStableCycle
//   MUST succeed at step <= M.
// - Conversely, if any infinite zero-support schedule exists, Greedy minimizes finite-horizon support,
//   so Greedy incurs 0 support for the first M cycles and reaches a stable cycle.
function canMaintainBasicForever(balances, config) {
  const m = balances.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const cost = config.basicRewardCost;
  if (!m || m * gain + EPS < cost) {
    return {feasible: false, stepsToCycle: null, cycle: null};
  }
  const b = [...balances];
  for (let step = 0; step <= m; step++) {
    const cycle = findStableCycle(b, config);
    if (cycle) return {feasible: true, stepsToCycle: step, cycle};
    if (step === m) break;
    const i = argmax(b);
    if (b[i] + EPS < cost) return {feasible: false, stepsToCycle: null, cycle: null};
    b[i] -= cost;
    for (let j = 0; j < m; j++) b[j] += gain;
  }
  return {feasible: false, stepsToCycle: null, cycle: null};
}

function infiniteFeasible(balances, config) {
  return canMaintainBasicForever(balances, config).feasible;
}

// Exact earliest start time (>= notBefore) to maintain basic rewards indefinitely without support.
// Returns null if M = 0 or M * R * D < B.
// Under M * R * D >= B, infinite feasibility from start t is equivalent to feasibility of the first M
// redemptions at t, t+D, ..., t+(M-1)D. Merging the smallest M independent purchase-release times
// gives the exact minimum start time.
function earliestBasic(balances, config, notBefore = 0) {
  const m = balances.length;
  const {basicRewardCost: cost, averageDailyPoints: rate, rewardDurationDays: duration} = config;
  if (!m || m * rate * duration + EPS < cost) return null;
  const purchases = Array(m).fill(1);
  let start = notBefore;
  for (let k = 0; k < m; k++) {
    let chosen = -1;
    let release = Infinity;
    for (let i = 0; i < m; i++) {
      const deficit = purchases[i] * cost - balances[i];
      const time = deficit <= EPS ? 0 : rate > 0 ? deficit / rate : Infinity;
      if (time < release) {
        chosen = i;
        release = time;
      }
    }
    if (chosen < 0 || !Number.isFinite(release)) return null;
    start = Math.max(start, release - k * duration);
    purchases[chosen]++;
  }
  return Math.max(0, start);
}

// Greedy basic-only simulation: at each cycle, pick the wallet with highest balance.
// If below B, add minimum support needed for that single wallet.
function greedyBasic(balances, config, count) {
  const m = balances.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const cost = config.basicRewardCost;
  const b = [...balances];
  const actions = [];
  let support = 0;
  for (let slot = 0; slot < count; slot++) {
    const i = argmax(b);
    const before = b[i];
    const amount = Math.max(0, cost - before);
    support += amount;
    b[i] += amount - cost;
    actions.push({slot, walletIndex: i, before, support: amount, cost, after: Math.max(0, b[i])});
    for (let j = 0; j < m; j++) b[j] += gain;
  }
  return {support, actions, finalBalances: b};
}

// Minimum support for `count` basic cycles under the uniform-income model.
// Proof of global optimality:
// 1. Any sequence of affordable basic payments reaches the same multiset of remainders at the first
//    shortage, since each wallet i has paid exactly floor((b_i + k*g)/B) times.
// 2. At a shortage, picking y <= x incurs delta = x - y extra immediate support. After swapping
//    identities of these equal-rate wallets, the alternative leaves delta more in one wallet, which
//    can reduce future support by at most delta. Thus choosing the largest balance is globally optimal.
// When M * R * D >= B and count >= M, no support is needed after M cycles, so this is also globally
// optimal for the infinite horizon.
function minimumSupport(balances, config, count) {
  if (!count) return {support: 0, actions: [], finalBalances: [...balances], proven: true};
  if (!balances.length) return null;
  return {...greedyBasic(balances, config, count), proven: true};
}

// Check whether redeeming a premium reward from wallet `index` is safe:
// 1. Wallet `index` has balance >= P (no support for premium).
// 2. Clone state, subtract P from wallet `index`.
// 3. Advance time by exactly one reward cycle D and add R * D to ALL wallets (including `index`).
// 4. Verify basic rewards can be maintained indefinitely without support via a valid schedule
//    leading to a repeatable stable cycle.
function isSafePremium(balances, index, config) {
  if (index < 0 || index >= balances.length) return {safe: false, stepsToCycle: null, cycle: null};
  if (balances[index] + EPS < config.premiumRewardCost) return {safe: false, stepsToCycle: null, cycle: null};
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const after = [...balances];
  after[index] -= config.premiumRewardCost;
  const next = after.map(v => v + gain);
  const check = canMaintainBasicForever(next, config);
  return {safe: check.feasible, stepsToCycle: check.stepsToCycle, cycle: check.cycle};
}

function safePremium(balances, index, config) {
  return isSafePremium(balances, index, config).safe;
}

// Find all wallets currently eligible and safe for a premium redemption; return best (highest balance).
// Testing candidates in descending balance order lets us return the first safe candidate immediately.
function pickSafePremium(balances, config) {
  const candidates = [];
  for (let i = 0; i < balances.length; i++) {
    if (balances[i] + EPS >= config.premiumRewardCost) candidates.push(i);
  }
  if (!candidates.length) return -1;
  candidates.sort((a, b) => (balances[b] - balances[a]) || (a - b));
  for (const i of candidates) {
    if (isSafePremium(balances, i, config).safe) return i;
  }
  return -1;
}

// Simulate continuous Greedy basic maintenance from `startDay` and check at every redemption slot
// whether a safe premium redemption is possible. Does NOT skip basic redemptions while waiting.
function findEarliestSafePremium(balances, config, startDay = 0) {
  const m = balances.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const cost = config.basicRewardCost;
  const premiumCost = config.premiumRewardCost;
  if (!m || m * gain + EPS < cost) {
    return {
      day: null,
      slot: null,
      walletIndex: null,
      reason: 'Thu nhập dài hạn thấp hơn chi phí quà thường; không thể chứng minh đổi quà cao cấp an toàn.',
    };
  }
  const netPerCycle = m * gain - cost;
  const maxSlots = netPerCycle <= EPS
    ? Math.max(m * 4, 20)
    : Math.min(20000, Math.max(m * 4, Math.ceil((premiumCost + m * cost) / netPerCycle) + m * 4));
  const b = [...balances];
  const seen = new Set();
  for (let slot = 0; slot < maxSlots; slot++) {
    const candidate = pickSafePremium(b, config);
    if (candidate >= 0) {
      return {
        day: startDay + slot * config.rewardDurationDays,
        slot,
        walletIndex: candidate,
        balance: b[candidate],
        reason: null,
      };
    }
    if (netPerCycle <= EPS && slot >= m) {
      const key = [...b].sort((a, c) => a - c).map(v => Math.round(v * 1e4)).join(',');
      if (seen.has(key)) break;
      seen.add(key);
    }
    const i = argmax(b);
    const support = Math.max(0, cost - b[i]);
    b[i] += support - cost;
    for (let j = 0; j < m; j++) b[j] += gain;
  }
  return {
    day: null,
    slot: null,
    walletIndex: null,
    reason: netPerCycle <= EPS
      ? 'Thu nhập vừa đủ duy trì quà thường và số dư hiện tại chưa đủ để đổi quà cao cấp an toàn.'
      : 'Chưa chứng minh được thời điểm đổi quà cao cấp an toàn.',
  };
}

// Find the earliest day along the Greedy basic trajectory from which no further support is needed
// (i.e. basic rewards can be maintained indefinitely without support).
function autonomy(balances, config, startDay = 0) {
  const m = balances.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const cost = config.basicRewardCost;
  if (!m || m * gain + EPS < cost) {
    return {
      day: null,
      permanent: false,
      reason: 'Thu nhập dài hạn thấp hơn chi phí quà thường; không thể tự duy trì vô thời hạn nếu không có hỗ trợ.',
    };
  }
  const b = [...balances];
  for (let k = 0; k <= m; k++) {
    const check = canMaintainBasicForever(b, config);
    if (check.feasible) {
      return {
        day: startDay + k * config.rewardDurationDays,
        permanent: true,
        stepsToCycle: check.stepsToCycle,
        cycle: check.cycle,
        reason: null,
      };
    }
    if (k === m) break;
    const i = argmax(b);
    const support = Math.max(0, cost - b[i]);
    b[i] += support - cost;
    for (let j = 0; j < m; j++) b[j] += gain;
  }
  return {day: null, permanent: false, reason: 'Chưa xác định được mốc tự vận hành.'};
}

function stamp(now, day) {
  return new Date(now + day * DAY_MS).toISOString();
}

function buildSchedule(wallets, config, startDay, now, count) {
  const m = wallets.length;
  const gain = config.averageDailyPoints * config.rewardDurationDays;
  const b = accrue(wallets.map(w => w.balance), config.averageDailyPoints, startDay);
  const transactions = [];
  for (let k = 0; k < count; k++) {
    const premiumCandidate = pickSafePremium(b, config);
    let index;
    let reward;
    let cost;
    if (premiumCandidate >= 0) {
      index = premiumCandidate;
      reward = 'premium';
      cost = config.premiumRewardCost;
    } else {
      index = argmax(b);
      reward = 'basic';
      cost = config.basicRewardCost;
    }
    const before = b[index];
    const support = Math.max(0, cost - before);
    if (reward === 'premium' && support > EPS) throw Error('Không được hỗ trợ cho quà cao cấp.');
    b[index] += support - cost;
    const day = startDay + k * config.rewardDurationDays;
    transactions.push({
      day,
      at: stamp(now, day),
      walletId: wallets[index].id,
      account: wallets[index].name,
      clusterName: wallets[index].clusterName,
      rewardId: reward,
      rewardName: reward === 'premium' ? 'Cao cấp' : 'Thường',
      before,
      support,
      cost,
      after: Math.max(0, b[index]),
      expiresAt: stamp(now, day + config.rewardDurationDays),
    });
    for (let j = 0; j < m; j++) b[j] += gain;
  }
  return transactions;
}

function analyze(all, input, now = Date.now(), options = {}) {
  const config = validate(input);
  const wallets = all.filter(w => w.selected);
  const base = {generatedAt: new Date(now).toISOString(), config, selectedCount: wallets.length, transactions: []};
  if (!wallets.length) return {...base, error: 'Chọn ít nhất một tài khoản để lập kế hoạch.'};

  const identities = new Set();
  for (const wallet of wallets) {
    if (wallet.accountKey && identities.has(wallet.accountKey)) {
      return {...base, error: `Tài khoản ${wallet.name} xuất hiện ở nhiều cluster. Chỉ chọn một nguồn cho cùng một ví.`};
    }
    if (wallet.accountKey) identities.add(wallet.accountKey);
  }
  const unknown = wallets.filter(w => !Number.isFinite(w.balance) || w.balance < 0);
  if (unknown.length) {
    return {...base, error: `Chưa có số dư hợp lệ: ${unknown.map(w => w.name).join(', ')}. Cập nhật dữ liệu cluster rồi tính lại.`};
  }

  const balances = wallets.map(w => w.balance);
  const due = Math.max(0, (Date.parse(config.currentRewardExpiresAt || '') - now) / DAY_MS) || 0;
  const atDue = accrue(balances, config.averageDailyPoints, due);
  const daily = wallets.length * config.averageDailyPoints;
  const perCycle = daily * config.rewardDurationDays;
  const financiallySustainable = perCycle + EPS >= config.basicRewardCost;

  let scheduleCount = Math.min(120, Math.max(12, wallets.length * 2));
  if (Number.isInteger(options.untilYear) && options.untilYear >= 2026) {
    const endMs = Date.UTC(options.untilYear, 11, 31, 23, 59, 59, 999);
    const startMs = now + due * DAY_MS;
    if (endMs >= startMs) {
      const spanDays = (endMs - startMs) / DAY_MS;
      scheduleCount = Math.min(2500, Math.max(12, Math.floor(spanDays / config.rewardDurationDays) + 1));
    }
  }
  const supportHorizon = financiallySustainable ? wallets.length : Math.min(scheduleCount, Math.max(12, wallets.length * 2));
  const assistance = minimumSupport(atDue, config, supportHorizon);
  const transactions = buildSchedule(wallets, config, due, now, scheduleCount);

  const basicDay = earliestBasic(balances, config, due);
  const premium = findEarliestSafePremium(atDue, config, due);
  const permanent = autonomy(atDue, config, due);
  const stableCheck = canMaintainBasicForever(atDue, config);

  const theoretical = !financiallySustainable
    ? null
    : config.premiumRewardCost === config.basicRewardCost
      ? 1
      : Math.min(1, (perCycle - config.basicRewardCost) / (config.premiumRewardCost - config.basicRewardCost));

  const supportEvents = assistance.actions
    .filter(action => action.support > EPS)
    .map(action => {
      const day = due + action.slot * config.rewardDurationDays;
      const wallet = wallets[action.walletIndex];
      return {day, at: stamp(now, day), account: wallet.name, clusterName: wallet.clusterName, points: action.support};
    });

  return {
    ...base,
    totalBalance: sum(balances),
    dailyIncome: daily,
    dueDay: due,
    dueAt: stamp(now, due),
    basicStart: {
      day: basicDay,
      at: basicDay === null ? null : stamp(now, basicDay),
      reason: basicDay === null
        ? 'Thu nhập dài hạn thấp hơn chi phí quà thường; không thể duy trì liên tục vô thời hạn nếu không có hỗ trợ.'
        : null,
    },
    premiumStart: premium.day !== null
      ? {
          day: premium.day,
          slot: premium.slot,
          walletIndex: premium.walletIndex,
          account: wallets[premium.walletIndex].name,
          clusterName: wallets[premium.walletIndex].clusterName,
          at: stamp(now, premium.day),
          reason: null,
        }
      : {day: null, slot: null, walletIndex: null, account: null, at: null, reason: premium.reason},
    support: {
      points: assistance.support,
      proven: assistance.proven,
      infinite: financiallySustainable,
      horizonCycles: supportHorizon,
      events: supportEvents,
    },
    stable: {
      possible: stableCheck.feasible,
      stepsToCycle: stableCheck.stepsToCycle,
      cycle: stableCheck.cycle ? stableCheck.cycle.order.map(i => wallets[i].name) : null,
    },
    autonomy: {
      ...permanent,
      at: permanent.day === null ? null : stamp(now, permanent.day),
    },
    sustainablePremium: {
      ratio: theoretical,
      cyclesPerPremium: theoretical > 0 ? 1 / theoretical : null,
      reason: theoretical === null
        ? 'Thu nhập không đủ duy trì quà thường vô thời hạn.'
        : theoretical === 0
          ? 'Thu nhập vừa đủ quà thường; chỉ có thể đổi cao cấp bằng số dư dư ban đầu.'
          : 'Tỷ lệ dài hạn ước tính theo phần thu nhập dư sau khi duy trì quà thường.',
    },
    next: transactions[0],
    firstPremiumInSchedule: transactions.find(t => t.rewardId === 'premium') || null,
    transactions,
  };
}

module.exports = {
  DEFAULTS,
  validate,
  accrue,
  findStableCycle,
  canMaintainBasicForever,
  infiniteFeasible,
  earliestBasic,
  greedyBasic,
  minimumSupport,
  isSafePremium,
  safePremium,
  findEarliestSafePremium,
  autonomy,
  buildSchedule,
  analyze,
};
