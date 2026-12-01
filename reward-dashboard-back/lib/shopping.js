'use strict';

// Exact voucher-to-wishlist optimizer.
// For a voucher of face value V and remaining pending items, finds the non-empty subset S
// minimizing Loss(S) = 2 * outOfPocket(S) + wastedVoucher(S),
// where outOfPocket = max(0, sum(S) - V) and wastedVoucher = max(0, V - sum(S)).
// Ties break by: lower out-of-pocket, higher high-priority count, fewer wasted items.

function itemMidPrice(item) {
  const min = Number(item.priceMin) || 0;
  const max = Math.max(min, Number(item.priceMax) || min);
  return Math.round((min + max) / 2);
}

function scoreSubset(sumMid, voucherValue, urgentCount, highCount, count) {
  const oop = Math.max(0, sumMid - voucherValue);
  const waste = Math.max(0, voucherValue - sumMid);
  return {
    loss: 2 * oop + waste,
    oop,
    waste,
    urgentCount,
    highCount,
    count,
  };
}

function isBetter(a, b) {
  if (!b) return true;
  // Urgent items always take top priority so they are scheduled in the earliest voucher slot
  if ((a.urgentCount > 0) !== (b.urgentCount > 0)) return a.urgentCount > b.urgentCount;
  if (a.loss !== b.loss) return a.loss < b.loss;
  if (a.urgentCount !== b.urgentCount) return a.urgentCount > b.urgentCount;
  if (a.oop !== b.oop) return a.oop < b.oop;
  if (a.highCount !== b.highCount) return a.highCount > b.highCount;
  if (a.count !== b.count) return a.count > b.count;
  return false;
}

function bestBundleForVoucher(items, voucherValue) {
  if (!Array.isArray(items) || !items.length || !Number.isFinite(voucherValue) || voucherValue <= 0) {
    return null;
  }

  // Prepare candidates; if > 20 items, keep the 20 most relevant (urgent > high > closest to V / smallest).
  let pool = items.map((item, idx) => ({
    item,
    idx,
    mid: itemMidPrice(item),
    urgent: item.priority === 'urgent' ? 1 : 0,
    high: item.priority === 'high' ? 1 : 0,
  }));
  if (pool.length > 20) {
    pool.sort((a, b) => (b.urgent - a.urgent) || (b.high - a.high) || (Math.abs(a.mid - voucherValue) - Math.abs(b.mid - voucherValue)) || (a.mid - b.mid));
    pool = pool.slice(0, 20);
  } else {
    pool.sort((a, b) => (b.urgent - a.urgent) || (b.mid - a.mid) || (b.high - a.high));
  }

  const n = pool.length;
  const suffixSum = Array(n + 1).fill(0);
  const suffixUrgent = Array(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1] + pool[i].mid;
    suffixUrgent[i] = suffixUrgent[i + 1] + pool[i].urgent;
  }

  let bestScore = null;
  let bestIndices = [];
  const chosen = [];

  function dfs(pos, sumMid, urgentCount, highCount) {
    if (chosen.length > 0) {
      const sc = scoreSubset(sumMid, voucherValue, urgentCount, highCount, chosen.length);
      if (isBetter(sc, bestScore)) {
        bestScore = sc;
        bestIndices = [...chosen];
      }
      if (sumMid >= voucherValue) return;
    }
    if (pos === n) return;
    if (bestScore) {
      if (bestScore.urgentCount > 0 && urgentCount === 0 && suffixUrgent[pos] === 0) return;
      const maxReachable = sumMid + suffixSum[pos];
      if ((bestScore.urgentCount === 0 || urgentCount > 0) && maxReachable < voucherValue && (voucherValue - maxReachable) > bestScore.loss) return;
    }

    chosen.push(pos);
    dfs(pos + 1, sumMid + pool[pos].mid, urgentCount + pool[pos].urgent, highCount + pool[pos].high);
    chosen.pop();

    dfs(pos + 1, sumMid, urgentCount, highCount);
  }

  dfs(0, 0, 0, 0);
  if (!bestIndices.length) return null;

  const picked = bestIndices.map(i => pool[i].item);
  const sumMin = picked.reduce((s, it) => s + (Number(it.priceMin) || 0), 0);
  const sumMax = picked.reduce((s, it) => s + Math.max(Number(it.priceMin) || 0, Number(it.priceMax) || 0), 0);
  const sumMid = picked.reduce((s, it) => s + itemMidPrice(it), 0);
  return {
    items: picked,
    voucherValue,
    sumMin,
    sumMax,
    sumMid,
    outOfPocketMin: Math.max(0, sumMin - voucherValue),
    outOfPocketMax: Math.max(0, sumMax - voucherValue),
    outOfPocketMid: Math.max(0, sumMid - voucherValue),
    wastedMin: Math.max(0, voucherValue - sumMax),
    wastedMax: Math.max(0, voucherValue - sumMin),
    wastedMid: Math.max(0, voucherValue - sumMid),
  };
}

function planShopping(items, transactions, rewardValues = {}) {
  const basicValue = Number(rewardValues.basicRewardValueVnd) || 0;
  const premiumValue = Number(rewardValues.premiumRewardValueVnd) || 0;
  const pending = (Array.isArray(items) ? items : []).filter(it => it.status !== 'bought');
  if (!pending.length || !Array.isArray(transactions) || !transactions.length || (basicValue <= 0 && premiumValue <= 0)) {
    return {
      assignments: [],
      itemSchedule: {},
      summary: {
        pendingCount: pending.length,
        assignedCount: 0,
        cyclesNeeded: 0,
        totalMin: pending.reduce((s, it) => s + (Number(it.priceMin) || 0), 0),
        totalMax: pending.reduce((s, it) => s + Math.max(Number(it.priceMin) || 0, Number(it.priceMax) || 0), 0),
        totalVoucher: 0,
        totalOutOfPocketMin: 0,
        totalOutOfPocketMax: 0,
        totalWastedMid: 0,
      },
    };
  }

  let remaining = [...pending];
  const assignments = [];
  const itemSchedule = {};
  let totalVoucher = 0;
  let totalOutOfPocketMin = 0;
  let totalOutOfPocketMax = 0;
  let totalWastedMid = 0;

  for (let slot = 0; slot < transactions.length && remaining.length > 0; slot++) {
    const tx = transactions[slot];
    const voucherValue = tx.rewardId === 'premium' ? premiumValue : basicValue;
    if (voucherValue <= 0) continue;
    const bundle = bestBundleForVoucher(remaining, voucherValue);
    if (!bundle) continue;
    const pickedIds = new Set(bundle.items.map(it => it.id));
    remaining = remaining.filter(it => !pickedIds.has(it.id));

    const entry = {
      slot,
      at: tx.at,
      day: tx.day,
      account: tx.account,
      clusterName: tx.clusterName,
      rewardId: tx.rewardId,
      ...bundle,
    };
    assignments.push(entry);
    totalVoucher += voucherValue;
    totalOutOfPocketMin += bundle.outOfPocketMin;
    totalOutOfPocketMax += bundle.outOfPocketMax;
    totalWastedMid += bundle.wastedMid;
    for (const it of bundle.items) {
      itemSchedule[it.id] = {
        slot,
        at: tx.at,
        rewardId: tx.rewardId,
        voucherValue,
        outOfPocketMin: bundle.outOfPocketMin,
        outOfPocketMax: bundle.outOfPocketMax,
        bundleSize: bundle.items.length,
      };
    }
  }

  return {
    assignments,
    itemSchedule,
    summary: {
      pendingCount: pending.length,
      assignedCount: pending.length - remaining.length,
      cyclesNeeded: assignments.length,
      totalMin: pending.reduce((s, it) => s + (Number(it.priceMin) || 0), 0),
      totalMax: pending.reduce((s, it) => s + Math.max(Number(it.priceMin) || 0, Number(it.priceMax) || 0), 0),
      totalVoucher,
      totalOutOfPocketMin,
      totalOutOfPocketMax,
      totalWastedMid,
    },
  };
}

module.exports = {itemMidPrice, bestBundleForVoucher, planShopping};
