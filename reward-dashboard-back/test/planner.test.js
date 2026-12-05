'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const p = require('../lib/planner');

const now = Date.parse('2026-01-01T00:00:00Z');
const makeWallets = (balances, selected = true) => balances.map((balance, i) => ({
  id: String(i),
  name: `Account ${i + 1}`,
  clusterName: 'Sample',
  selected: Array.isArray(selected) ? selected[i] : selected,
  balance,
}));
const sample = () => makeWallets([4261, 3932, 2376, 458, 1605, 1104, 1069, 975]);
const small = (extra = {}) => ({
  ...p.DEFAULTS,
  basicRewardCost: 10,
  premiumRewardCost: 18,
  rewardDurationDays: 1,
  averageDailyPoints: 4,
  ...extra,
});
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);

// Independent exhaustive brute-force oracle for finite-horizon minimum support.
function bruteMinSupport(b, cost, gain, count, allowSupport = false, memo = new Map()) {
  if (!count) return 0;
  const key = [...b].sort((a, z) => a - z).map(v => v.toFixed(5)).join(',') + ':' + count;
  if (memo.has(key)) return memo.get(key);
  let best = Infinity;
  const affordable = b.some(v => v + 1e-7 >= cost);
  for (let i = 0; i < b.length; i++) {
    const support = Math.max(0, cost - b[i]);
    if (support > 1e-7 && (!allowSupport || affordable)) continue;
    const after = [...b];
    after[i] += support - cost;
    best = Math.min(best, support + bruteMinSupport(after.map(v => v + gain), cost, gain, count - 1, allowSupport, memo));
  }
  memo.set(key, best);
  return best;
}

// Exhaustive brute-force check: can we find ANY sequence of `horizon` zero-support basic redemptions?
function bruteBasicFeasible(b, cost, gain, horizon) {
  return bruteMinSupport(b, cost, gain, horizon, false) === 0;
}

let seed = 5917;
function random(n) {
  seed = (1664525 * seed + 1013904223) >>> 0;
  return seed % n;
}

test('1. Tổng thu nhập thấp hơn chi phí duy trì (M*R*D < B)', () => {
  // 2 wallets * 150/day * 3 days = 900 < 3000
  const wallets = makeWallets([10000, 10000]);
  const r = p.analyze(wallets, p.DEFAULTS, now);
  assert.equal(r.basicStart.day, null);
  assert.equal(r.premiumStart.day, null);
  assert.equal(r.autonomy.permanent, false);
  assert.equal(r.autonomy.day, null);
  assert.equal(r.stable.possible, false);
  assert.equal(r.sustainablePremium.ratio, null);
  assert.equal(r.support.infinite, false);
  assert.ok(r.transactions.every(t => t.rewardId === 'basic'));
});

test('2. Tổng thu nhập bằng chi phí duy trì (M*R*D == B)', () => {
  // 2 wallets * 500/day * 3 days = 3000 == B
  const cfg = {...p.DEFAULTS, averageDailyPoints: 500};
  // Tight balances: can maintain basic indefinitely after initial support, never enough surplus for premium
  const tight = p.analyze(makeWallets([3000, 0]), cfg, now);
  assert.equal(tight.autonomy.permanent, true);
  assert.equal(tight.support.points, 1500);
  assert.equal(tight.autonomy.day, 6);
  assert.equal(tight.premiumStart.day, null);
  assert.equal(tight.sustainablePremium.ratio, 0);

  // Surplus initial balances: can safely redeem premium using excess initial balance
  const rich = p.analyze(makeWallets([5400, 3000]), cfg, now);
  assert.equal(rich.autonomy.permanent, true);
  assert.equal(rich.support.points, 0);
  assert.equal(rich.autonomy.day, 0);
  assert.equal(rich.premiumStart.day, 0);
  assert.equal(rich.premiumStart.account, 'Account 1');
  assert.equal(rich.next.rewardId, 'premium');
});

test('3. Tổng thu nhập cao hơn chi phí duy trì (M*R*D > B): sample 8 wallets', () => {
  const r = p.analyze(sample(), p.DEFAULTS, now);
  near(r.basicStart.day, 0.3);
  assert.equal(r.support.points, 45);
  assert.equal(r.support.proven, true);
  assert.equal(r.support.infinite, true);
  assert.equal(r.support.events.length, 1);
  assert.equal(r.support.events[0].day, 9);
  assert.equal(r.support.events[0].account, 'Account 5');
  assert.equal(r.autonomy.permanent, true);
  assert.equal(r.autonomy.day, 12);
  assert.equal(r.sustainablePremium.ratio, 0.25);
  assert.ok(r.premiumStart.day !== null && r.premiumStart.day >= 12);
  assert.equal(r.next.day, 0);
  assert.equal(r.next.rewardId, 'basic');
  // Verify the reported earliest safe premium is genuinely safe
  const sim = p.greedyBasic(sample().map(w => w.balance), p.DEFAULTS, r.premiumStart.slot);
  assert.equal(p.safePremium(sim.finalBalances, r.premiumStart.walletIndex, p.DEFAULTS), true);
});

test('4. Tổng số dư đủ nhưng không có ví riêng lẻ đủ điểm (không cộng gộp)', () => {
  // 2 wallets with 2500 each = 5000 total >= 3000, but neither can pay 3000 independently
  const cfg = {...p.DEFAULTS, averageDailyPoints: 500};
  const r = p.analyze(makeWallets([2500, 2500]), cfg, now);
  assert.equal(r.next.support, 500);
  assert.equal(r.support.points, 500);
  assert.equal(r.next.before, 2500);
  assert.equal(r.next.after, 0);
  near(r.basicStart.day, 1); // Wait 1 day so both reach 3000
});

test('5. Có ví đủ điểm đổi quà cao cấp nhưng đổi xong sẽ gián đoạn quà thường', () => {
  // M=2, R=500, D=3, g=1500, B=3000, P=5400.
  // Balances [6000, 0]: W0 can afford 5400, leaving [600, 0] + 1500 = [2100, 1500] -> next basic fails!
  const cfg = {...p.DEFAULTS, averageDailyPoints: 500};
  assert.equal(p.safePremium([6000, 0], 0, cfg), false);
  const r = p.analyze(makeWallets([6000, 0]), cfg, now);
  assert.equal(r.next.rewardId, 'basic');
  assert.equal(r.support.points, 0);
  assert.equal(r.autonomy.permanent, true);
  assert.equal(r.autonomy.day, 0);
  assert.equal(r.premiumStart.day, null);
});

test('6. Có thể đổi quà cao cấp an toàn ngay lập tức', () => {
  // M=2, R=500, D=3, g=1500, B=3000, P=5400.
  // Balances [5400, 1500]: W0 pays 5400 -> [0, 1500] + 1500 = [1500, 3000] -> stable cycle (W1=3000, W0=1500+1500=3000)!
  const cfg = {...p.DEFAULTS, averageDailyPoints: 500};
  assert.equal(p.safePremium([5400, 1500], 0, cfg), true);
  const r = p.analyze(makeWallets([5400, 1500]), cfg, now);
  assert.equal(r.next.rewardId, 'premium');
  assert.equal(r.next.account, 'Account 1');
  assert.equal(r.next.support, 0);
  assert.equal(r.support.points, 0);
  assert.equal(r.premiumStart.day, 0);
});

test('7. Ví vừa đổi quà cao cấp tiếp tục tích lũy và tham gia đổi quà thường', () => {
  // M=2, R=500, D=3, g=1500, B=3000, P=5400.
  // Day 0: W0 (5400) pays premium -> 0. Accrue +1500 -> [1500, 3000].
  // Day 3: W1 (3000) pays basic -> 0. Accrue +1500 -> [3000, 1500].
  // Day 6: W0 (3000) pays basic! Proves W0 was NOT excluded after premium.
  const cfg = {...p.DEFAULTS, averageDailyPoints: 500};
  const r = p.analyze(makeWallets([5400, 1500]), cfg, now);
  assert.equal(r.transactions[0].rewardId, 'premium');
  assert.equal(r.transactions[0].account, 'Account 1');
  assert.equal(r.transactions[1].rewardId, 'basic');
  assert.equal(r.transactions[1].account, 'Account 2');
  assert.equal(r.transactions[2].rewardId, 'basic');
  assert.equal(r.transactions[2].account, 'Account 1');
  assert.equal(r.transactions[2].before, 3000);
  assert.equal(r.transactions[2].support, 0);
});

test('8. Thêm hoặc bỏ ví khỏi danh sách làm thay đổi kết quả chính xác', () => {
  const baseWallets = sample();
  const full = p.analyze(baseWallets, p.DEFAULTS, now);
  assert.equal(full.selectedCount, 8);
  assert.equal(full.autonomy.permanent, true);

  // Deselect 2 wallets -> 6 wallets * 150 * 3 = 2700 < 3000 -> unsustainable!
  const six = baseWallets.map((w, i) => ({...w, selected: i < 6}));
  const rSix = p.analyze(six, p.DEFAULTS, now);
  assert.equal(rSix.selectedCount, 6);
  assert.equal(rSix.autonomy.permanent, false);
  assert.equal(rSix.basicStart.day, null);
  assert.equal(rSix.premiumStart.day, null);

  // Add a rich 9th wallet -> 9 wallets * 150 * 3 = 4050 > 3000, eliminates the 45-point support
  const nine = [...baseWallets, {id: '8', name: 'Account 9', clusterName: 'Sample', selected: true, balance: 3500}];
  const rNine = p.analyze(nine, p.DEFAULTS, now);
  assert.equal(rNine.selectedCount, 9);
  assert.equal(rNine.support.points, 0);
  assert.equal(rNine.autonomy.day, 0);
  assert.ok(rNine.premiumStart.day < full.premiumStart.day);
});

test('9. Thay đổi từng tham số trong 4 tham số nghiệp vụ (B, P, D, R)', () => {
  const wallets = sample();
  const base = p.analyze(wallets, p.DEFAULTS, now);

  // Change B (basicRewardCost): increase above M*R*D (3600) -> unsustainable
  const highB = p.analyze(wallets, {...p.DEFAULTS, basicRewardCost: 4000, premiumRewardCost: 5400}, now);
  assert.equal(highB.autonomy.permanent, false);

  // Change P (premiumRewardCost): lower to 4000 -> safe premium comes much earlier
  const lowP = p.analyze(wallets, {...p.DEFAULTS, premiumRewardCost: 4000}, now);
  assert.ok(lowP.premiumStart.day !== null && lowP.premiumStart.day < base.premiumStart.day);

  // Change D (rewardDurationDays): decrease to 2 -> 8*150*2 = 2400 < 3000 -> unsustainable
  const shortD = p.analyze(wallets, {...p.DEFAULTS, rewardDurationDays: 2}, now);
  assert.equal(shortD.autonomy.permanent, false);

  // Change R (averageDailyPoints): increase to 200 -> 8*200*3 = 4800 -> no support needed
  const highR = p.analyze(wallets, {...p.DEFAULTS, averageDailyPoints: 200}, now);
  assert.equal(highR.support.points, 0);
  assert.equal(highR.autonomy.day, 0);
});

test('10a. Vét cạn đối chiếu Greedy: hỗ trợ tối thiểu trùng khớp tuyệt đối trên tập nhỏ', () => {
  const c0 = small({averageDailyPoints: 0});
  assert.equal(p.minimumSupport([0], c0, 3).support, 30);
  for (let trial = 0; trial < 90; trial++) {
    const m = 1 + random(3);
    const b = Array.from({length: m}, () => random(25));
    const cfg = small({averageDailyPoints: random(5)});
    const count = 1 + random(7);
    const optimum = bruteMinSupport(b, cfg.basicRewardCost, cfg.averageDailyPoints, count, true);
    const result = p.minimumSupport(b, cfg, count);
    assert.equal(result.proven, true);
    near(result.support, optimum);
  }
});

test('10b. Vét cạn đối chiếu earliestBasic trên tập nhỏ (M*R*D >= B)', () => {
  for (let trial = 0; trial < 80; trial++) {
    const m = 1 + random(3);
    const b = Array.from({length: m}, () => random(26));
    // Ensure M * R * D >= B (= 10)
    const minR = Math.ceil(10 / m);
    const cfg = small({averageDailyPoints: minR + random(4)});
    const day = p.earliestBasic(b, cfg, 0);
    assert.ok(day !== null);
    const funded = b.map(v => v + day * cfg.averageDailyPoints);
    assert.equal(p.canMaintainBasicForever(funded, cfg).feasible, true);
    assert.equal(bruteBasicFeasible(funded, 10, cfg.averageDailyPoints, m + 3), true);
    if (day > 1e-4) {
      const earlier = b.map(v => v + (day - 1e-4) * cfg.averageDailyPoints);
      assert.equal(bruteBasicFeasible(earlier, 10, cfg.averageDailyPoints, m), false);
    }
  }
});

test('10c. Vét cạn đối chiếu canMaintainBasicForever & findStableCycle (gồm trường hợp cần Greedy dẫn tới chu kỳ)', () => {
  // Specific case: [30, 0], M=2, g=5, B=10 -> findStableCycle is null at t=0, but Greedy leads to stable cycle!
  const cfg2 = small({averageDailyPoints: 5});
  assert.equal(p.findStableCycle([30, 0], cfg2), null);
  const check = p.canMaintainBasicForever([30, 0], cfg2);
  assert.equal(check.feasible, true);
  assert.ok(check.stepsToCycle > 0 && check.stepsToCycle <= 2);

  // Random brute-force comparison
  for (let trial = 0; trial < 80; trial++) {
    const m = 1 + random(3);
    const b = Array.from({length: m}, () => random(32));
    const minR = Math.ceil(10 / m);
    const cfg = small({averageDailyPoints: minR + random(4)});
    const actual = p.canMaintainBasicForever(b, cfg).feasible;
    const expected = bruteBasicFeasible(b, 10, cfg.averageDailyPoints, m);
    assert.equal(actual, expected, `Mismatch for b=[${b}], R=${cfg.averageDailyPoints}`);
    if (actual) {
      // Long replay check: Greedy must survive 500 cycles with 0 support
      const sim = p.greedyBasic(b, cfg, 500);
      assert.equal(sim.support, 0);
    }
  }
});

test('10d. Vét cạn đối chiếu isSafePremium trên tập nhỏ', () => {
  for (let trial = 0; trial < 80; trial++) {
    const m = 1 + random(3);
    const b = Array.from({length: m}, () => random(36));
    const minR = Math.ceil(10 / m);
    const cfg = small({averageDailyPoints: minR + random(4)});
    for (let i = 0; i < m; i++) {
      const actual = p.safePremium(b, i, cfg);
      let expected = false;
      if (b[i] >= cfg.premiumRewardCost) {
        const next = [...b];
        next[i] -= cfg.premiumRewardCost;
        const afterCycle = next.map(v => v + cfg.averageDailyPoints * cfg.rewardDurationDays);
        expected = bruteBasicFeasible(afterCycle, cfg.basicRewardCost, cfg.averageDailyPoints * cfg.rewardDurationDays, m + 2);
      }
      assert.equal(actual, expected, `Premium safety mismatch for b=[${b}], i=${i}, R=${cfg.averageDailyPoints}`);
    }
  }
});

test('10e. Replay toàn bộ lịch trên dữ liệu ngẫu nhiên: bảo toàn số dư độc lập, không âm, cao cấp luôn an toàn', () => {
  for (let trial = 0; trial < 40; trial++) {
    const m = 1 + random(6);
    const wallets = makeWallets(Array.from({length: m}, () => random(80)));
    const cfg = small({averageDailyPoints: random(7)});
    const r = p.analyze(wallets, cfg, now);
    const b = wallets.map(w => w.balance);
    let day = 0;
    for (const t of r.transactions) {
      for (let i = 0; i < m; i++) b[i] += cfg.averageDailyPoints * (t.day - day);
      day = t.day;
      const idx = Number(t.walletId);
      near(t.before, b[idx]);
      b[idx] += t.support - t.cost;
      near(t.after, b[idx]);
      assert.ok(b.every(v => v >= -1e-7));
      if (t.rewardId === 'premium') {
        assert.equal(t.support, 0);
        // After advancing 1 cycle, Greedy basic must maintain forever with 0 support
        const afterCycle = b.map(v => v + cfg.averageDailyPoints * cfg.rewardDurationDays);
        assert.equal(p.canMaintainBasicForever(afterCycle, cfg).feasible, true);
        assert.equal(p.greedyBasic(afterCycle, cfg, 100).support, 0);
      }
    }
  }
});

test('11. Chỉ tính ví được chọn; số dư null báo lỗi; không đổi sớm khi quà hiện tại còn hạn', () => {
  const cs = sample();
  cs.push({id: 'outside', name: 'outside', selected: false, balance: 1e10});
  const config = {...p.DEFAULTS, currentRewardExpiresAt: new Date(now + 2.5 * 86400000).toISOString()};
  const r = p.analyze(cs, config, now);
  assert.equal(r.totalBalance, 15780);
  assert.equal(r.dailyIncome, 1200);
  assert.equal(r.next.day, 2.5);
  assert.ok(r.transactions.every(t => t.walletId !== 'outside'));
  assert.equal(r.support.points, 0);

  cs[0].balance = null;
  assert.match(p.analyze(cs, config, now).error, /Chưa có số dư/);
  assert.match(p.analyze([], config, now).error, /Chọn/);

  const zero = p.analyze(makeWallets([0]), {...p.DEFAULTS, averageDailyPoints: 0}, now);
  assert.equal(zero.basicStart.day, null);
  assert.equal(zero.premiumStart.day, null);
  assert.equal(zero.autonomy.permanent, false);
});

test('12. Chỉ giữ 4 tham số nghiệp vụ và hạn quà tùy chọn khi validate', () => {
  const c = p.validate({...p.DEFAULTS, guaranteeDays: 30, safetyFactor: 0.9, mode: 'Premium', supportBudget: 100});
  assert.deepEqual(Object.keys(c), Object.keys(p.DEFAULTS));
  for (const bad of [{averageDailyPoints: -1}, {basicRewardCost: 0}, {premiumRewardCost: 1}, {rewardDurationDays: 1.2}]) {
    assert.throws(() => p.validate(bad));
  }
});

test('13. SQLite store dùng số dư thực từng tài khoản, chống ghi đè cũ, cập nhật khi snapshot đổi', async () => {
  const db = new DatabaseSync(':memory:');
  const sources = [{
    id: 'host-1',
    name: 'Server',
    receivedAt: '2026-01-01T00:00:00Z',
    payload: JSON.stringify({
      accounts: [
        {email: 'one@test', lastPoints: 2500},
        {email: 'two@test', lastPoints: 2500},
        {email: 'unknown@test', lastPoints: null},
      ],
    }),
  }];
  const make = () => require('../lib/planner-store')(db, () => sources);
  const store = make();
  let state = store.view();
  assert.equal(state.wallets.length, 3);
  assert.ok(state.wallets.every(w => !w.selected));
  state = store.configure({
    version: state.version,
    config: p.DEFAULTS,
    selectedWalletIds: [state.wallets[0].id, state.wallets[1].id],
    balance: 999999,
  });
  assert.equal(state.wallets[0].balance, 2500);
  assert.equal(make().view().selectedWalletIds.length, 2);
  assert.throws(() => store.configure({version: 0, config: p.DEFAULTS, selectedWalletIds: []}));
  const report = await store.analyze();
  assert.equal(report.next.support, 500); // Two 2500 wallets cannot pool to buy 3000.
  const revision = state.inputRevision;
  sources[0].payload = JSON.stringify({
    accounts: [
      {email: 'one@test', lastPoints: 3500},
      {email: 'two@test', lastPoints: 2500},
    ],
  });
  state = store.view();
  assert.notEqual(state.inputRevision, revision);
  assert.equal(state.wallets[0].balance, 3500);
  assert.equal((await store.analyze()).next.support, 0);
  sources.length = 0;
  assert.equal(store.view().wallets.length, 0);
  assert.match((await store.analyze()).error, /Chọn/);
  db.close();
});

test('14. Dự báo dài hạn đến hết năm 2030: đầy đủ giao dịch liên tục, bảo toàn số dư', () => {
  const start = Date.parse('2026-11-30T00:00:00Z');
  const r = p.analyze(sample(), p.DEFAULTS, start, {untilYear: 2030});
  assert.ok(r.transactions.length >= 490, `Expected >= 490 tx, got ${r.transactions.length}`);
  const last = r.transactions[r.transactions.length - 1];
  assert.ok(new Date(last.at).getUTCFullYear() === 2030 && new Date(last.at).getUTCMonth() === 11);
  assert.equal(r.transactions.reduce((s, t) => s + t.support, 0), 45);
  assert.ok(r.transactions.some(t => t.rewardId === 'premium'));
  assert.ok(r.transactions.every(t => t.after >= 0));
});

test('15. Đổi quà thường thay quà cao cấp: tính lại lịch và chỉ trừ điểm một lần', async () => {
  const db = new DatabaseSync(':memory:');
  const redeemedMs = Date.now() - 60000;
  const redeemedAt = new Date(redeemedMs).toISOString();
  const observedAt = new Date(redeemedMs - 60000).toISOString();
  const expiresAt = new Date(redeemedMs + 3 * 86400000).toISOString();
  const sources = [{
    id: 'host-1',
    name: 'Server 1',
    receivedAt: observedAt,
    payload: JSON.stringify({
      accounts: [
        {email: 'nick1@test', lastPoints: 5500, lastEndAt: observedAt},
        {email: 'nick2@test', lastPoints: 3500},
      ],
    }),
  }];
  const store = require('../lib/planner-store')(db, () => sources);
  let state = store.view();
  state = store.configure({
    version: state.version,
    config: {...p.DEFAULTS, averageDailyPoints: 1000},
    selectedWalletIds: [state.wallets[0].id, state.wallets[1].id],
  });

  const original = await store.analyze();
  assert.equal(original.next.rewardId, 'premium');
  const created = store.createRedemption({
    walletId: original.next.walletId,
    rewardId: 'basic',
    pointsSpent: 2725,
    redeemedAt,
    note: 'Voucher -275',
  });
  assert.equal(created.redemption.rewardId, 'basic');
  assert.equal(created.redemption.pointsSpent, 2725);
  assert.equal(created.redemption.status, 'pending_sync');
  assert.equal(created.state.wallets[0].balance, 2775);
  assert.equal(created.state.wallets[0].rawBalance, 5500);
  assert.equal(created.state.wallets[1].balance, 3500);
  assert.equal(created.state.effectiveExpiresAt, expiresAt);
  const revised = await store.analyze();
  assert.equal(revised.totalBalance, 6275);
  assert.equal(revised.next.at, expiresAt);
  assert.equal(revised.next.rewardId, 'premium');

  // 2. Update redemption record
  const updated = store.updateRedemption(created.redemption.id, {pointsSpent: 2800, note: 'Voucher -200'});
  assert.equal(updated.redemption.pointsSpent, 2800);
  assert.equal(updated.redemption.note, 'Voucher -200');
  assert.equal(updated.state.wallets[0].balance, 2700);

  // A newer cluster snapshot can still carry the same old account balance.
  const syncedAt = new Date(redeemedMs + 30000).toISOString();
  sources[0].receivedAt = syncedAt;
  assert.equal(store.view().wallets[0].balance, 2700);

  sources[0].payload = JSON.stringify({
    accounts: [
      {email: 'nick1@test', lastPoints: 2825, lastEndAt: syncedAt},
      {email: 'nick2@test', lastPoints: 3650},
    ],
  });
  const afterSync = store.view();
  assert.equal(afterSync.wallets[0].balance, 2825);
  assert.equal(afterSync.wallets[0].pendingSpent, 0);
  assert.equal(afterSync.redemptions[0].status, 'reconciled');
  assert.equal(afterSync.wallets[1].balance, 3650);
  assert.equal(afterSync.redemptions.length, 1);

  // 4. Delete redemption record restores effectiveExpiresAt to null
  const finalState = store.deleteRedemption(created.redemption.id).state;
  assert.equal(finalState.redemptions.length, 0);
  assert.equal(finalState.effectiveExpiresAt, null);
  db.close();
});

test('16. Thuật toán ghép món đồ vào voucher: tối thiểu tiền túi và tránh bỏ phí voucher', () => {
  const s = require('../lib/shopping');
  // Case 1: Exact fit 60k + 40k = 100k -> 0 out-of-pocket, 0 waste
  const items1 = [
    {id: 'a', name: 'A', priceMin: 60000, priceMax: 60000, status: 'pending'},
    {id: 'b', name: 'B', priceMin: 40000, priceMax: 40000, status: 'pending'},
    {id: 'c', name: 'C', priceMin: 80000, priceMax: 80000, status: 'pending'},
  ];
  const b1 = s.bestBundleForVoucher(items1, 100000);
  assert.deepEqual(b1.items.map(i => i.id).sort(), ['a', 'b']);
  assert.equal(b1.outOfPocketMid, 0);
  assert.equal(b1.wastedMid, 0);

  // Case 2: 5k vs 52k on 50k voucher -> pick 52k (2k out-of-pocket) instead of wasting 45k voucher
  const b2 = s.bestBundleForVoucher([
    {id: 'tiny', name: 'Tiny', priceMin: 5000, priceMax: 5000, status: 'pending'},
    {id: 'fit', name: 'Fit', priceMin: 52000, priceMax: 52000, status: 'pending'},
  ], 50000);
  assert.deepEqual(b2.items.map(i => i.id), ['fit']);
  assert.equal(b2.outOfPocketMid, 2000);

  // Case 2b: Urgent item takes top priority over normal items (even if normal item fits 100k exact)
  const bUrgent = s.bestBundleForVoucher([
    {id: 'u1', name: 'Urgent', priceMin: 70000, priceMax: 70000, priority: 'urgent', status: 'pending'},
    {id: 'n1', name: 'Normal Exact', priceMin: 100000, priceMax: 100000, priority: 'normal', status: 'pending'},
    {id: 'n2', name: 'Filler', priceMin: 30000, priceMax: 30000, priority: 'normal', status: 'pending'},
  ], 100000);
  assert.deepEqual(bUrgent.items.map(i => i.id).sort(), ['n2', 'u1']);
  assert.equal(bUrgent.outOfPocketMid, 0);

  // Case 3: Price range + multi-cycle planning skipping bought items
  const txs = [
    {at: '2026-12-05T00:00:00Z', day: 4, account: 'A1', clusterName: 'C', rewardId: 'basic'},
    {at: '2026-12-09T00:00:00Z', day: 8, account: 'A2', clusterName: 'C', rewardId: 'premium'},
  ];
  const plan = s.planShopping([
    {id: 'i1', name: 'Item 1', priceMin: 45000, priceMax: 55000, status: 'pending'},
    {id: 'i2', name: 'Item 2', priceMin: 95000, priceMax: 105000, status: 'pending'},
    {id: 'i3', name: 'Already Bought', priceMin: 50000, priceMax: 50000, status: 'bought'},
  ], txs, {basicRewardValueVnd: 50000, premiumRewardValueVnd: 100000});
  assert.equal(plan.summary.pendingCount, 2);
  assert.equal(plan.summary.cyclesNeeded, 2);
  assert.equal(plan.assignments[0].items[0].id, 'i1');
  assert.equal(plan.assignments[0].outOfPocketMin, 0);
  assert.equal(plan.assignments[0].outOfPocketMax, 5000);
  assert.equal(plan.assignments[1].items[0].id, 'i2');
  assert.equal(plan.assignments[1].outOfPocketMin, 0);
  assert.equal(plan.assignments[1].outOfPocketMax, 5000);
});

test('17. SQLite wishlist CRUD, lưu giá trị quy đổi tiền và upload/xóa ảnh an toàn', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-test-'));
  const db = new DatabaseSync(':memory:');
  const store = require('../lib/planner-store')(db, () => [], {uploadsDir: tmpDir});

  // Save custom reward cash values
  const v = store.saveRewardValues({basicRewardValueVnd: 55000, premiumRewardValueVnd: 120000});
  assert.equal(v.rewardValues.basicRewardValueVnd, 55000);
  assert.equal(v.rewardValues.premiumRewardValueVnd, 120000);

  // Minimal valid 1x1 PNG data URL
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const created = store.createWishlistItem({
    name: 'Cáp Type-C',
    category: 'tech',
    priceMin: 45000,
    priceMax: 55000,
    priority: 'high',
    note: 'Màu đen',
    imageData: png1x1,
  });
  assert.equal(created.item.name, 'Cáp Type-C');
  assert.equal(created.item.category, 'tech');
  assert.equal(created.item.priceMin, 45000);
  assert.equal(created.item.priceMax, 55000);
  assert.ok(created.item.imageFile && fs.existsSync(path.join(tmpDir, created.item.imageFile)));

  // Mark bought & update category
  const updated = store.updateWishlistItem(created.item.id, {status: 'bought', category: 'household', note: 'Đã mua'});
  assert.equal(updated.item.status, 'bought');
  assert.equal(updated.item.category, 'household');

  // Delete removes image file too
  const imgPath = path.join(tmpDir, created.item.imageFile);
  store.deleteWishlistItem(created.item.id);
  assert.equal(fs.existsSync(imgPath), false);
  assert.equal(store.listWishlist().length, 0);

  db.close();
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('18. Nhiều nhóm quà độc lập: khóa chọn trùng ví, tách riêng wishlist/lịch sử và ảnh đại diện nhóm', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grp-test-'));
  const db = new DatabaseSync(':memory:');
  const sources = [{
    id: 'host-1',
    name: 'Server 1',
    receivedAt: '2026-12-01T00:00:00.000Z',
    payload: JSON.stringify({
      accounts: [
        {email: 'w1@test', lastPoints: 4000},
        {email: 'w2@test', lastPoints: 3500},
      ],
    }),
  }];
  const store = require('../lib/planner-store')(db, () => sources, {uploadsDir: tmpDir});
  const g1 = store.view();
  assert.equal(g1.groups.length, 1);

  // Assign w1 to Group 1
  const g1Saved = store.configure({
    version: g1.version,
    config: {...p.DEFAULTS, averageDailyPoints: 1000},
    selectedWalletIds: [g1.wallets[0].id],
  }, g1.groupId);
  assert.equal(g1Saved.selectedWalletIds.length, 1);

  // Create Group 2 with PNG avatar
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const createdG2 = store.createGroup({name: 'Nhóm Grab', imageData: png1x1});
  assert.equal(createdG2.group.name, 'Nhóm Grab');
  assert.ok(createdG2.group.imageFile && fs.existsSync(path.join(tmpDir, createdG2.group.imageFile)));

  // In Group 2 view, w1 is locked to Group 1
  const g2View = store.view(createdG2.group.id);
  assert.equal(g2View.wallets[0].assignedGroupId, g1.groupId);
  assert.equal(g2View.wallets[1].assignedGroupId, null);

  // Attempting to select w1 in Group 2 MUST throw
  assert.throws(() => store.configure({
    version: g2View.version,
    config: p.DEFAULTS,
    selectedWalletIds: [g2View.wallets[0].id],
  }, createdG2.group.id), /đang thuộc nhóm/);

  // Selecting w2 in Group 2 succeeds
  store.configure({
    version: g2View.version,
    config: {...p.DEFAULTS, averageDailyPoints: 1000},
    selectedWalletIds: [g2View.wallets[1].id],
  }, createdG2.group.id);

  // Separate wishlists per group
  store.createWishlistItem({name: 'Món Shopee', category: 'food', priceMin: 50000}, g1.groupId);
  store.createWishlistItem({name: 'Món Grab', category: 'food', priceMin: 60000}, createdG2.group.id);
  assert.equal(store.listWishlist(g1.groupId).length, 1);
  assert.equal(store.listWishlist(createdG2.group.id).length, 1);
  assert.equal(store.listWishlist(g1.groupId)[0].name, 'Món Shopee');
  assert.equal(store.listWishlist(createdG2.group.id)[0].name, 'Món Grab');

  // Multi-group summary returns both
  const sum = await store.analyzeAllSummary();
  assert.equal(sum.groups.length, 2);

  // Deleting Group 2 removes its avatar & wishlist, keeps Group 1 intact
  const g2Img = path.join(tmpDir, createdG2.group.imageFile);
  store.deleteGroup(createdG2.group.id);
  assert.equal(fs.existsSync(g2Img), false);
  assert.equal(store.listGroups().length, 1);
  assert.equal(store.listWishlist(g1.groupId).length, 1);

  // Cannot delete the last remaining group
  assert.throws(() => store.deleteGroup(g1.groupId), /duy nhất/);

  db.close();
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('19. Multi-tenant users-store và cách ly dữ liệu theo owner_user_id', () => {
  const {DatabaseSync} = require('node:sqlite');
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const createUsersStore = require('../lib/users-store');
  const createStore = require('../lib/planner-store');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-test-'));
  const db = new DatabaseSync(':memory:');
  const users = createUsersStore(db, {adminUsername: 'admin', adminPassword: 'secret123', legacyIngestToken: 'legacy-tok'});

  // Admin seeded & authenticates + legacy token resolves to admin
  const admin = users.authenticate('admin', 'secret123');
  assert.equal(admin.id, 'admin');
  assert.equal(admin.role, 'admin');
  assert.equal(users.findByIngestToken('legacy-tok').id, 'admin');
  assert.equal(users.authenticate('admin', 'wrong'), null);

  // Create second user with own ingest token
  const bob = users.createUser({username: 'bob', password: 'bobpassword', role: 'user'});
  assert.equal(bob.role, 'user');
  assert.equal(users.findByIngestToken(bob.ingestToken).id, bob.id);
  assert.equal(users.authenticate('bob', 'bobpassword').id, bob.id);

  // Regenerate bob's token invalidates old token
  const oldBobTok = bob.ingestToken;
  const bobRegen = users.regenerateIngestToken(bob.id);
  assert.notEqual(bobRegen.ingestToken, oldBobTok);
  assert.equal(users.findByIngestToken(oldBobTok), null);
  assert.equal(users.findByIngestToken(bobRegen.ingestToken).id, bob.id);

  // Change password works
  users.changePassword(bob.id, {currentPassword: 'bobpassword', newPassword: 'newpassword1'});
  assert.equal(users.authenticate('bob', 'bobpassword'), null);
  assert.equal(users.authenticate('bob', 'newpassword1').id, bob.id);

  // Planner store isolation between admin and bob
  const clustersByUser = {
    admin: [{id: 'c_admin', name: 'my-pc', receivedAt: '2026-12-01T00:00:00Z', payload: JSON.stringify({accounts: [{email: 'a@test', lastPoints: 4000}]})}],
    [bob.id]: [{id: 'c_bob', name: 'my-pc', receivedAt: '2026-12-01T00:00:00Z', payload: JSON.stringify({accounts: [{email: 'b@test', lastPoints: 3500}]})}],
  };
  const store = createStore(db, uid => clustersByUser[uid] || [], {uploadsDir: tmpDir});
  const adminStore = store.forUser('admin');
  const bobStore = store.forUser(bob.id);

  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const adminItem = adminStore.createWishlistItem({name: 'Admin Item', priceMin: 50000, imageData: tinyPng});
  const bobItem = bobStore.createWishlistItem({name: 'Bob Item', priceMin: 80000, imageData: tinyPng});

  // Complete isolation of wallets, wishlist, groups, and uploaded images
  assert.equal(adminStore.view().wallets[0].name, 'a@test');
  assert.equal(bobStore.view().wallets[0].name, 'b@test');
  assert.equal(adminStore.listWishlist().length, 1);
  assert.equal(adminStore.listWishlist()[0].name, 'Admin Item');
  assert.equal(bobStore.listWishlist().length, 1);
  assert.equal(bobStore.listWishlist()[0].name, 'Bob Item');
  assert.equal(adminStore.ownsImageFile(adminItem.item.imageFile), true);
  assert.equal(adminStore.ownsImageFile(bobItem.item.imageFile), false);
  assert.equal(bobStore.ownsImageFile(bobItem.item.imageFile), true);
  assert.equal(bobStore.ownsImageFile(adminItem.item.imageFile), false);

  // Cross-tenant delete rejected
  assert.throws(() => bobStore.deleteWishlistItem(adminItem.item.id), /Không tìm thấy/);

  // Delete bob + cleanup removes bob's data & image, leaves admin untouched
  const bobImgPath = path.join(tmpDir, bobItem.item.imageFile);
  assert.equal(fs.existsSync(bobImgPath), true);
  bobStore.deleteUserData();
  users.deleteUser(bob.id, 'admin');
  assert.equal(fs.existsSync(bobImgPath), false);
  assert.equal(adminStore.listWishlist().length, 1);
  assert.throws(() => users.deleteUser('admin', 'admin'), /mặc định/);

  db.close();
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('20. Chia sẻ cluster chọn lọc từng tài khoản cho nhiều user và cập nhật realtime', () => {
  const {DatabaseSync} = require('node:sqlite');
  const createUsersStore = require('../lib/users-store');
  const createSharesStore = require('../lib/cluster-shares');

  const db = new DatabaseSync(':memory:');
  const users = createUsersStore(db, {adminUsername: 'owner', adminPassword: 'secret123', legacyIngestToken: 'tok-owner'});
  const bob = users.createUser({username: 'bob', password: 'bobpassword'});
  const carol = users.createUser({username: 'carol', password: 'carolpassword'});

  db.exec(`CREATE TABLE clusters (
    cluster_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL DEFAULT 'admin',
    name TEXT NOT NULL,
    received_at TEXT NOT NULL,
    last_seen_at TEXT,
    payload TEXT NOT NULL,
    source_name TEXT,
    status TEXT NOT NULL DEFAULT 'approved',
    account_count INTEGER NOT NULL DEFAULT 0,
    name_managed INTEGER NOT NULL DEFAULT 0,
    legacy_identity INTEGER NOT NULL DEFAULT 0
  ) STRICT`);

  const shares = createSharesStore(db);
  const initialPayload = {
    accounts: [
      {email: 'acc1@outlook.com', lastPoints: 3000},
      {email: 'acc2@outlook.com', lastPoints: 4000},
      {email: 'acc3@outlook.com', lastPoints: 5000},
    ],
    activityDays: {
      'acc1@outlook.com': [{day: '2026-12-01', points: {balanceEnd: 3000, gained: 150}}],
      'acc2@outlook.com': [{day: '2026-12-01', points: {balanceEnd: 4000, gained: 200}}],
      'acc3@outlook.com': [{day: '2026-12-01', points: {balanceEnd: 5000, gained: 250}}],
    },
  };
  db.prepare(`INSERT INTO clusters (cluster_id, owner_user_id, name, received_at, last_seen_at, payload, source_name, status, account_count)
    VALUES ('cl_1', 'admin', 'ubuntu-4g', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', ?, 'ubuntu-4g', 'approved', 3)`)
    .run(JSON.stringify(initialPayload));

  // Share ONLY acc1 to bob, and ONLY acc2 + acc3 to carol
  shares.upsertShare({clusterId: 'cl_1', ownerUserId: 'admin', targetUserId: bob.id, shareAll: false, sharedEmails: ['acc1@outlook.com']});
  shares.upsertShare({clusterId: 'cl_1', ownerUserId: 'admin', targetUserId: carol.id, shareAll: false, sharedEmails: ['acc2@outlook.com', 'acc3@outlook.com']});

  assert.equal(shares.shareCountsByOwner('admin').get('cl_1'), 2);

  const bobClusters = shares.getSharedApprovedClustersForUser(bob.id);
  assert.equal(bobClusters.length, 1);
  assert.equal(bobClusters[0].sharedBy, 'owner');
  assert.equal(bobClusters[0].accountCount, 1);
  const bobPayload = JSON.parse(bobClusters[0].payload);
  assert.deepEqual(bobPayload.accounts.map(a => a.email), ['acc1@outlook.com']);
  assert.deepEqual(Object.keys(bobPayload.activityDays), ['acc1@outlook.com']);

  const carolClusters = shares.getSharedApprovedClustersForUser(carol.id);
  const carolPayload = JSON.parse(carolClusters[0].payload);
  assert.deepEqual(carolPayload.accounts.map(a => a.email), ['acc2@outlook.com', 'acc3@outlook.com']);

  // Realtime update: cluster syncs new points -> bob & carol immediately see updated points
  initialPayload.accounts[0].lastPoints = 3250;
  initialPayload.accounts[1].lastPoints = 4300;
  db.prepare("UPDATE clusters SET payload = ?, received_at = '2026-12-01T11:00:00Z' WHERE cluster_id = 'cl_1'")
    .run(JSON.stringify(initialPayload));
  assert.equal(JSON.parse(shares.getSharedApprovedClustersForUser(bob.id)[0].payload).accounts[0].lastPoints, 3250);
  assert.equal(JSON.parse(shares.getSharedApprovedClustersForUser(carol.id)[0].payload).accounts[0].lastPoints, 4300);

  // Revoke bob's share -> bob loses access, carol keeps hers
  shares.revokeShare('cl_1', 'admin', bob.id);
  assert.equal(shares.getSharedApprovedClustersForUser(bob.id).length, 0);
  assert.equal(shares.getSharedApprovedClustersForUser(carol.id).length, 1);

  db.close();
});
