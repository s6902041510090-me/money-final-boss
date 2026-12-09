'use strict';

/**
 * Core domain logic for Money Tracker
 * Pure functions extracted so formulas, migrations, backup checks,
 * undo history, and pay-yourself-first rules can be tested via Node test runner
 * while keeping index.html 100% single-file offline capable.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MoneyCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MS_PER_DAY = 86400000;
  const BACKUP_INTERVAL_DAYS = 7;

  function localDateISO(dateObj) {
    const d = dateObj || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function resolveAccId(accounts, name, fallbackId) {
    const fb = fallbackId || 'scb';
    const found = (accounts || []).find(x => x.name === name || x.id === name);
    return found ? found.id : fb;
  }

  function migrateData(state) {
    const entries = (state.entries || []).map(e => ({ ...e }));
    const transfers = (state.transfers || []).map(t => ({ ...t }));
    const accounts = (state.accounts || []).map(a => ({ ...a }));
    let changed = false;

    const validIds = new Set(accounts.map(a => a.id));
    const byName = new Map(accounts.map(a => [a.name, a.id]));

    entries.forEach(e => {
      if (!e.acc || !validIds.has(e.acc)) {
        let nextAcc;
        if (e.acc && byName.has(e.acc)) nextAcc = byName.get(e.acc);
        else if (byName.has(e.method)) nextAcc = byName.get(e.method);
        else nextAcc = e.method === 'เงินสด' ? 'cash' : 'scb';
        if (e.acc !== nextAcc) {
          e.acc = nextAcc;
          changed = true;
        }
      }
    });

    transfers.forEach(t => {
      ['from', 'to'].forEach(k => {
        if (!validIds.has(t[k])) {
          const mapped = byName.has(t[k])
            ? byName.get(t[k])
            : (t[k] === 'เงินสด' ? 'cash' : 'scb');
          if (t[k] !== mapped) {
            t[k] = mapped;
            changed = true;
          }
        }
      });
    });

    return { entries, transfers, accounts, changed };
  }

  function calcAccountBalance(accountId, accounts, entries, transfers) {
    const acc = (accounts || []).find(x => x.id === accountId);
    if (!acc) return 0;
    let bal = Number(acc.open) || 0;
    (entries || []).forEach(e => {
      if (e.acc === accountId) {
        const amt = Number(e.amount) || 0;
        bal += e.type === 'income' ? amt : -amt;
      }
    });
    (transfers || []).forEach(t => {
      const amt = Number(t.amount) || 0;
      if (t.to === accountId) bal += amt;
      if (t.from === accountId) bal -= amt;
    });
    // Avoid floating point drift like 100.00000000000001
    return Math.round(bal * 100) / 100;
  }

  function calcSummaryTotals(entries, plans) {
    let inc = 0;
    let exp = 0;
    (entries || []).forEach(e => {
      const amt = Number(e.amount) || 0;
      if (e.type === 'income') inc += amt;
      else if (e.type === 'expense') exp += amt;
    });
    const pendingPlans = (plans || [])
      .filter(p => p.status !== 'paid')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);
    return {
      income: Math.round(inc * 100) / 100,
      expense: Math.round(exp * 100) / 100,
      net: Math.round((inc - exp) * 100) / 100,
      pendingPlans: Math.round(pendingPlans * 100) / 100
    };
  }

  function calcDailyAllowance({ todayISO, accounts, entries, transfers, plans, dailySet }) {
    const y = +todayISO.substring(0, 4);
    const m = +todayISO.substring(5, 7);
    const d = +todayISO.substring(8, 10);
    const dim = new Date(y, m, 0).getDate();
    const left = Math.max(1, dim - d + 1);

    const activeIds = (accounts || [])
      .filter(a => a.role === 'daily' || a.role === 'hub')
      .map(a => a.id);

    const bal = activeIds.reduce(
      (s, id) => s + calcAccountBalance(id, accounts, entries, transfers),
      0
    );

    const spent = (entries || [])
      .filter(
        e =>
          e.type === 'expense' &&
          e.date === todayISO &&
          activeIds.includes(e.acc) &&
          !(e.note || '').includes('จากแผนรายจ่าย')
      )
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);

    const end = `${todayISO.substring(0, 7)}-${String(dim).padStart(2, '0')}`;
    const bills = (plans || [])
      .filter(p => p.status !== 'paid' && p.due <= end)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);

    const sv = Number((dailySet && dailySet.sv) || 0);
    const pool = Math.round((bal + spent - bills - sv) * 100) / 100;
    const rawAllow = pool / left;
    const allow = rawAllow > 0 ? Math.floor(rawAllow) : Math.ceil(rawAllow);

    return {
      bal: Math.round(bal * 100) / 100,
      spent: Math.round(spent * 100) / 100,
      bills: Math.round(bills * 100) / 100,
      sv,
      left,
      pool,
      allow
    };
  }

  function evaluateBackupStatus({ lastBackupISO, nowISO, hasData, snoozedUntilISO }) {
    if (!hasData) {
      return { shouldRemind: false, reason: 'empty', daysSince: null };
    }
    if (snoozedUntilISO && nowISO < snoozedUntilISO) {
      return { shouldRemind: false, reason: 'snoozed', daysSince: null };
    }
    if (!lastBackupISO) {
      return { shouldRemind: true, reason: 'never', daysSince: null };
    }
    const tNow = Date.parse(nowISO + 'T00:00:00Z');
    const tLast = Date.parse(lastBackupISO.substring(0, 10) + 'T00:00:00Z');
    if (isNaN(tNow) || isNaN(tLast)) {
      return { shouldRemind: true, reason: 'never', daysSince: null };
    }
    const daysSince = Math.floor((tNow - tLast) / MS_PER_DAY);
    if (daysSince >= BACKUP_INTERVAL_DAYS) {
      return { shouldRemind: true, reason: 'overdue', daysSince };
    }
    return { shouldRemind: false, reason: 'recent', daysSince };
  }

  function calcSaveFirstSuggestion({ incomeAmount, receivingAccId, accounts, savePct }) {
    const amt = Number(incomeAmount) || 0;
    const pct = Number.isFinite(Number(savePct)) ? Math.max(0, Math.min(100, Number(savePct))) : 10;
    const saveAcc = (accounts || []).find(a => a.role === 'save');
    if (!saveAcc || amt <= 0 || pct <= 0) {
      return { shouldPrompt: false, suggestedAmount: 0, fromId: receivingAccId, toId: null, pct };
    }
    if (saveAcc.id === receivingAccId) {
      return { shouldPrompt: false, suggestedAmount: 0, fromId: receivingAccId, toId: saveAcc.id, pct };
    }
    const suggestedAmount = Math.round((amt * (pct / 100)) * 100) / 100;
    if (suggestedAmount <= 0) {
      return { shouldPrompt: false, suggestedAmount: 0, fromId: receivingAccId, toId: saveAcc.id, pct };
    }
    return {
      shouldPrompt: true,
      suggestedAmount,
      fromId: receivingAccId,
      toId: saveAcc.id,
      toName: saveAcc.name,
      pct
    };
  }

  function updateEntryById(entries, id, patch, accounts) {
    let updated = false;
    const next = (entries || []).map(e => {
      if (e.id !== id) return e;
      updated = true;
      const method = patch.method !== undefined ? patch.method : e.method;
      const acc = patch.acc !== undefined ? patch.acc : resolveAccId(accounts, method, e.acc || 'scb');
      return {
        ...e,
        ...patch,
        method,
        acc,
        amount: Number(patch.amount !== undefined ? patch.amount : e.amount)
      };
    });
    next.sort((a, b) => b.date.localeCompare(a.date));
    return { entries: next, updated };
  }

  function updatePlanById(plans, id, patch) {
    let updated = false;
    const next = (plans || []).map(p => {
      if (p.id !== id) return p;
      updated = true;
      return {
        ...p,
        ...patch,
        amount: Number(patch.amount !== undefined ? patch.amount : p.amount)
      };
    });
    next.sort((a, b) => a.due.localeCompare(b.due));
    return { plans: next, updated };
  }

  function removeItemWithSnapshot(list, id) {
    const idx = (list || []).findIndex(item => item.id === id);
    if (idx === -1) return { list: [...(list || [])], removed: null };
    const removed = { ...list[idx] };
    const next = list.filter(item => item.id !== id);
    return { list: next, removed, index: idx };
  }

  function restoreSnapshotItem(list, removedItem, sortFn) {
    if (!removedItem) return [...(list || [])];
    const exists = (list || []).some(x => x.id === removedItem.id);
    if (exists) return [...list];
    const next = [...(list || []), { ...removedItem }];
    if (typeof sortFn === 'function') next.sort(sortFn);
    return next;
  }

  // 1) กวาดเศษเงินเหลือรายวันเข้ากระปุก (Daily Leftover Sweep)
  function calcLeftoverSweep({ todayISO, dailySet, entries, accounts, transfers, sweptDates }) {
    const saveAcc = (accounts || []).find(a => a.role === 'save');
    if (!saveAcc) return { shouldOffer: false, reason: 'no_save_account' };

    const meals = Number((dailySet && dailySet.meals) || 0);
    const price = Number((dailySet && dailySet.price) || 0);
    const water = Number((dailySet && dailySet.water) || 0);
    const dailyLimit = Math.round((meals * price + water) * 100) / 100;
    if (dailyLimit <= 0) return { shouldOffer: false, reason: 'no_limit' };

    const tToday = new Date(todayISO + 'T00:00:00');
    tToday.setDate(tToday.getDate() - 1);
    const targetDate = localDateISO(tToday);

    if ((sweptDates || []).includes(targetDate)) {
      return { shouldOffer: false, reason: 'already_swept', targetDate };
    }

    const dayExpenses = (entries || []).filter(
      e => e.type === 'expense' && e.date === targetDate && !(e.note || '').includes('จากแผนรายจ่าย')
    );
    // ถ้าเมื่อวานไม่มีการจดรายจ่ายเลย ไม่เตือนกวาดมั่วเพราะผู้ใช้อาจแค่ลืมจด
    if (!dayExpenses.length) {
      return { shouldOffer: false, reason: 'no_entries', targetDate, dailyLimit };
    }

    const foodWaterSpent = dayExpenses
      .filter(e => e.cat === 'อาหาร/เครื่องดื่ม' || e.cat === 'ค่าน้ำ')
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const totalDaySpent = dayExpenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);

    // ใช้ยอดค่าข้าว+น้ำเทียบกับงบข้าว+น้ำ (แต่ถ้ารวมรายจ่ายอื่นของวันนั้นเกินงบข้าว+น้ำ ก็ถือว่าไม่เหลือเศษ)
    const spent = Math.round(Math.max(foodWaterSpent, totalDaySpent) * 100) / 100;
    const leftover = Math.round((dailyLimit - spent) * 100) / 100;
    if (leftover <= 0) {
      return { shouldOffer: false, reason: 'no_leftover', targetDate, dailyLimit, spent, leftover: 0 };
    }

    // เลือกกระเป๋าต้นทาง: กระเป๋ารายวันก่อน ถ้าเงินในกระเป๋ารายวันไม่พอให้สลับไปกระเป๋าศูนย์กลางอัตโนมัติ
    const candidates = [
      ...(accounts || []).filter(a => a.role === 'daily' && a.id !== saveAcc.id),
      ...(accounts || []).filter(a => a.role === 'hub' && a.id !== saveAcc.id)
    ];
    let chosenFrom = null;
    let chosenBal = 0;
    for (const acc of candidates) {
      const bal = calcAccountBalance(acc.id, accounts, entries, transfers);
      if (bal >= leftover) {
        chosenFrom = acc;
        chosenBal = bal;
        break;
      }
      if (!chosenFrom && bal > 0) {
        chosenFrom = acc;
        chosenBal = bal;
      }
    }
    if (!chosenFrom || chosenBal <= 0) {
      return { shouldOffer: false, reason: 'insufficient_balance', targetDate, dailyLimit, spent, leftover };
    }

    const suggestedSweep = Math.round(Math.min(leftover, chosenBal) * 100) / 100;
    return {
      shouldOffer: suggestedSweep > 0,
      targetDate,
      dailyLimit,
      spent,
      leftover,
      suggestedSweep,
      fromId: chosenFrom.id,
      fromName: chosenFrom.name,
      toId: saveAcc.id,
      toName: saveAcc.name
    };
  }

  // 2) เงินใช้ได้จริงหลังหักบิลและเงินเก็บเดือนนี้ (ไม่นับรวมบัญชีเงินเก็บ เพื่อกฎ 2-3 เท่าก่อนซื้อของอยากได้)
  function calcDiscretionaryCash({ todayISO, accounts, entries, transfers, plans, dailySet }) {
    const y = +todayISO.substring(0, 4);
    const m = +todayISO.substring(5, 7);
    const dim = new Date(y, m, 0).getDate();
    const end = `${todayISO.substring(0, 7)}-${String(dim).padStart(2, '0')}`;

    const spendableIds = (accounts || [])
      .filter(a => a.role === 'daily' || a.role === 'hub')
      .map(a => a.id);

    const spendableBal = Math.round(
      spendableIds.reduce((s, id) => s + calcAccountBalance(id, accounts, entries, transfers), 0) * 100
    ) / 100;

    const billsThisMonth = Math.round(
      (plans || [])
        .filter(p => p.status !== 'paid' && p.due <= end)
        .reduce((s, p) => s + (Number(p.amount) || 0), 0) * 100
    ) / 100;

    const plannedSave = Number((dailySet && dailySet.sv) || 0);
    const freeCash = Math.round((spendableBal - billsThisMonth - plannedSave) * 100) / 100;

    return {
      spendableBal,
      billsThisMonth,
      plannedSave,
      freeCash
    };
  }

  function evaluateWishlistItem({ item, nowMs, freeCash, dailyFoodWater }) {
    const amount = Math.max(0, Number(item.amount) || 0);
    const mult = Math.max(1, Number(item.mult) || 3);
    const coolHours = Math.max(0, Number(item.coolHours) || 48);
    const createdAtMs = Number(item.createdAtMs) || nowMs;

    const unlockAtMs = createdAtMs + coolHours * 3600000;
    const msLeft = Math.max(0, unlockAtMs - nowMs);
    const hoursLeft = Math.ceil(msLeft / 3600000);
    const coolDone = msLeft === 0;

    const requiredCash = Math.round(amount * mult * 100) / 100;
    const usableFree = Math.max(0, Number(freeCash) || 0);
    const affordDone = amount > 0 ? usableFree >= requiredCash : true;
    const shortfall = Math.round(Math.max(0, requiredCash - usableFree) * 100) / 100;
    const currentMultiple = amount > 0 ? Math.round((usableFree / amount) * 100) / 100 : 0;
    const daysOfFoodEquiv =
      dailyFoodWater && dailyFoodWater > 0
        ? Math.round((amount / dailyFoodWater) * 10) / 10
        : null;

    return {
      coolDone,
      hoursLeft,
      unlockAtMs,
      requiredCash,
      affordDone,
      shortfall,
      currentMultiple,
      readyToBuy: coolDone && affordDone,
      daysOfFoodEquiv
    };
  }

  // WCAG 2.1 contrast helper for automated verification
  function hexLuminance(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const rgb = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255).map(v =>
      v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    );
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  }

  function contrastRatio(hex1, hex2) {
    const l1 = hexLuminance(hex1);
    const l2 = hexLuminance(hex2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  return {
    BACKUP_INTERVAL_DAYS,
    localDateISO,
    resolveAccId,
    migrateData,
    calcAccountBalance,
    calcSummaryTotals,
    calcDailyAllowance,
    evaluateBackupStatus,
    calcSaveFirstSuggestion,
    updateEntryById,
    updatePlanById,
    removeItemWithSnapshot,
    restoreSnapshotItem,
    calcLeftoverSweep,
    calcDiscretionaryCash,
    evaluateWishlistItem,
    hexLuminance,
    contrastRatio
  };
});
