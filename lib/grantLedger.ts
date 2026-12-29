import type { LeaveGrant, LeaveRequest, LeaveType } from "./types";
import { calcTotalLeave, currentLeaveYearStart, getCompletedMonths, round1 } from "./leaveCalc";

import { addYearsToDateStr, toLocalDateStr } from "./dateUtils";
import { isHoliday } from "./holidays";

export function koreaDate(value: Date | string = new Date()): string {
  return new Date(new Date(value).getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

export function grantExpiryDate(grantedAt: string): Date {
  return new Date(Date.parse(addYearsToDateStr(koreaDate(grantedAt), 1) + "T00:00:00+09:00") - 1);
}

export function isGrantExpired(grant: LeaveGrant, asOf = new Date()): boolean {
  return grant.days > 0 && asOf > grantExpiryDate(grant.grantedAt);
}

function isActiveGrant(g: LeaveGrant, date: string) {
  const start = koreaDate(g.grantedAt);
  return g.days > 0 && start <= date && date < addYearsToDateStr(start, 1);
}

export function workDates(start: string, end: string, holidays: Record<string,string> = {}) {
  const dates: string[] = [];
  const d = new Date(start + "T00:00:00");
  if (isNaN(+d) || toLocalDateStr(d) !== start || !/^\d{4}-\d{2}-\d{2}$/.test(end)
      || end < start || toLocalDateStr(new Date(end + "T00:00:00")) !== end) return [];
  for (let i = 0; toLocalDateStr(d) <= end; i++, d.setDate(d.getDate() + 1)) {
    if (i > 3660) return [];
    const day = toLocalDateStr(d);
    if (d.getDay() % 6 && !isHoliday(day, holidays)) dates.push(day);
  }
  return dates;
}

function effectiveRemaining(grant: LeaveGrant): number {
  return grant.remainingDays ?? grant.days;
}

/**
 * "총 연차"/"잔여"/"+N일 부여" 뱃지에 공통으로 쓰는 값 — 만료 안 된 부여의 "지금 남은" 일수 합계.
 * 월차와 똑같이 다룬다: 다 쓴 부여는 총/사용/잔여 어디에도 흔적을 남기지 않고 그냥 사라진다
 * (사용분은 calcUsedLeave에 잡히지 않음 — 총에서도 안 잡히니 서로 상쇄해서 0으로 떨어짐).
 */
export function grantRemainingTotal(grants: LeaveGrant[], userId: string, asOf: Date = new Date()): number {
  return grants
    .filter((g) => g.userId === userId && isActiveGrant(g, koreaDate(asOf)))
    .reduce((sum, g) => sum + effectiveRemaining(g), 0);
}

const NO_DEDUCTION_TYPES: LeaveType[] = ["sick", "reservist"];

// Keep the original charged quantity for old records without a calendar snapshot.
function slices(r: LeaveRequest) {
  const dates = r.workDates ?? workDates(r.startDate, r.endDate);
  const unit = r.type.startsWith("half-") ? 0.5 : 1;
  let left = r.days;
  let legacy = (r.grantDeductions ?? []).reduce((n,d) => n + (d.date ? 0 : d.days), 0);
  const rows = [];
  for (const date of dates.length ? dates : [r.startDate]) {
    if (left <= 0) break;
    const days = date === dates.at(-1) || !dates.length ? left : Math.min(unit,left);
    left -= days;
    const dated = (r.grantDeductions ?? []).reduce((n,d) => n + (d.date === date ? d.days : 0), 0);
    const old = Math.min(legacy, days);
    legacy -= old;
    rows.push({ date, days: Math.max(0, days - dated - old) });
  }
  return rows;
}

export function simulateBaseConsumption(
  requests: LeaveRequest[], userId: string, joinDate: string, yearStart: string, asOf = new Date(),
) {
  const rows = requests.filter(r => r.userId === userId && r.status === "approved" && !NO_DEDUCTION_TYPES.includes(r.type))
    .flatMap(slices).sort((a,b) => a.date.localeCompare(b.date));
  let monthlyUsed = 0, annualUsedThisYear = 0;
  const ceiling = Math.min(11, getCompletedMonths(joinDate, asOf));
  for (const {date,days} of rows) {
    const monthly = joinDate && date >= joinDate && date < addYearsToDateStr(joinDate,1)
      ? Math.min(days, Math.max(0, ceiling - monthlyUsed)) : 0;
    monthlyUsed += monthly;
    if (date >= yearStart && date.slice(0,4) === String(asOf.getFullYear())) annualUsedThisYear += days - monthly;
  }
  return {monthlyUsed, annualUsedThisYear};
}

// Allocate only the new approval. Existing deductions remain reversible by grant ID.
export function allocate(req: LeaveRequest, prior: LeaveRequest[], grants: LeaveGrant[], join: string) {
  const plan: GrantConsumption[] = [];
  if (NO_DEDUCTION_TYPES.includes(req.type)) return plan;
  const pool = grants.map(g => ({...g, remainingDays: effectiveRemaining(g)}));
  const used = prior.filter(r => r.userId === req.userId && r.status === "approved" && !NO_DEDUCTION_TYPES.includes(r.type))
    .flatMap(slices).filter(row => row.date >= join && row.date < addYearsToDateStr(join,1))
    .sort((a,b) => a.date.localeCompare(b.date));
  let reserved = 0, i = 0;
  for (const {date,days} of slices(req)) {
    while (i < used.length && used[i].date <= date) reserved += used[i++].days;
    const at = new Date(date + "T12:00:00+09:00");
    const cap = join && date >= join && date < addYearsToDateStr(join,1)
      ? Math.min(11, getCompletedMonths(join,new Date(date + "T12:00:00"))) : 0;
    const monthly = Math.min(days, Math.max(0,cap - reserved));
    const parts = planGrantConsumption(pool,req.userId,days-monthly,at);
    for (const part of parts) {
      pool.find(g => g.id === part.grantId)!.remainingDays -= part.days;
      plan.push({...part,date});
    }
    // Count advance leave against later monthly accruals as in the original ledger.
    reserved += days - parts.reduce((sum,p)=>sum+p.days,0);
  }
  return plan;
}

/**
 * "사용 연차" 계산 — 월차/연차 소진분만 집계한다(전체 우선순위: 월차 > 부여 > 연차).
 * 부여 소진분은 여기 안 잡힌다 — 부여는 월차처럼 "다 쓰면 총에서도 같이 사라지는" 취급이라,
 * 총(grantRemainingTotal)에서 이미 안 보이는 이상 사용량에도 남길 필요가 없다(안 그러면
 * 총 0인데 사용만 남아 "마이너스처럼" 보이는 이상한 그림이 됨).
 *
 * 월차 소진분은 월차가 아직 살아있는 동안(근속 1년 미만)만 포함하고 소멸 후에는 제외한다 —
 * 이미 쓴 월차가 소멸 시점에 연차에서 또 깎이는 이중 차감을 막기 위함(부여와 동일한 원리).
 */
export function calcUsedLeave(
  requests: LeaveRequest[],
  userId: string,
  joinDate: string,
  yearStart: string,
  asOf: Date = new Date(),
  grants: LeaveGrant[] = [],
): number {
  const { monthlyUsed, annualUsedThisYear } = simulateBaseConsumption(requests, userId, joinDate, yearStart, asOf);
  const monthlyExpired = getCompletedMonths(joinDate, asOf) >= 12;
  // Manual debits belong to the fiscal year of posting. They do not consume
  // a positive grant a second time or follow the employee into a new year.
  const today = koreaDate(asOf);
  const debits = grants.reduce((sum, g) => {
    if (g.userId !== userId || !(g.days < 0)) return sum;
    const posted = koreaDate(g.grantedAt);
    return posted >= yearStart && posted >= joinDate && posted <= today &&
      posted.slice(0,4) === today.slice(0,4) ? sum - g.days : sum;
  }, 0);
  return round1((monthlyExpired ? 0 : monthlyUsed) + annualUsedThisYear + debits);
}

/** "총 연차(월차+연차) + 부여 잔여 - 월차/연차 사용"을 한 번에 계산 — leaveBalance에 그대로 SET하는 값. */
export function calcRemainingLeave(
  requests: LeaveRequest[],
  grants: LeaveGrant[],
  userId: string,
  joinDate: string,
  asOf: Date = new Date(),
): number {
  const totalLeave = calcTotalLeave(joinDate, asOf);
  const yearStart = currentLeaveYearStart(joinDate, asOf);
  const used = calcUsedLeave(requests, userId, joinDate, yearStart, asOf, grants);
  const granted = grantRemainingTotal(grants, userId, asOf);
  return round1(totalLeave + granted - used);
}

export interface GrantConsumption {
  grantId: string;
  date?: string;
  days: number;
}

/**
 * 휴가 승인 시 소비할 부여 연차를 오래된 것부터(FIFO) 계획.
 * 부여分으로 충당 못하는 나머지는 개인 연차(leaveBalance)에서 그대로 차감됨(호출부에서 처리).
 */
export function planGrantConsumption(
  grants: LeaveGrant[],
  userId: string,
  daysNeeded: number,
  asOf: Date = new Date()
): GrantConsumption[] {
  if (daysNeeded <= 0) return [];
  const active = grants
    .filter((g) => g.userId === userId && isActiveGrant(g, koreaDate(asOf)) && effectiveRemaining(g) > 0)
    .sort((a, b) => a.grantedAt.localeCompare(b.grantedAt));

  const plan: GrantConsumption[] = [];
  let remaining = daysNeeded;
  for (const g of active) {
    if (remaining <= 0) break;
    const avail = effectiveRemaining(g);
    const take = Math.min(avail, remaining);
    if (take > 0) {
      plan.push({ grantId: g.id, days: take });
      remaining -= take;
    }
  }
  return plan;
}
