import { actor, denied, validId } from "@/lib/serverAuth";
import { allocate, calcRemainingLeave, koreaDate, workDates } from "@/lib/grantLedger";
import { toLocalDateStr } from "@/lib/dateUtils";
import { calcTotalLeave } from "@/lib/leaveCalc";
import { LEAVE_TYPE_LABELS, type LeaveRequest, type LeaveGrant } from "@/lib/types";
import { notify } from "@/lib/notify";
import { maskName } from "@/lib/piiMask";
import { FieldValue } from "firebase-admin/firestore";

const invalid = new Error("invalid");
const editable = ["type","startDate","endDate","reason","projectName","progress","deadlineStatus",
  "handoverNotes","emergencyContact","checkResearchNote","checkGanttChart","checkStakeholder","department","role"];

export async function POST(req:Request) {
  const me = await actor(req);
  if (!me) return denied();
  const {db,uid,manager} = me;
  const {action,id,request:input,userId,days,reason,note,date} = await req.json();
  if (action === "import" && process.env.NODE_ENV === "production") return denied();
  const create = ["create","bulk","import"].includes(action);
  if (!manager && !["create","edit","cancel"].includes(action)) return denied();
  const users = db.collection("leave_portal_users");
  const requests = db.collection("leave_portal_requests");
  const grants = db.collection("leave_portal_grants");
  const staffAction = ["grant","resign"].includes(action);
  if (!create && !staffAction && !validId(id)) return denied();
  const ref = create || staffAction ? requests.doc() : requests.doc(id);
  const now = new Date().toISOString(), today = koreaDate(now);
  const asOf = new Date(today+"T12:00:00");
  try {
    const result = await db.runTransaction(async tx => {
      const caller = (await tx.get(me.ref)).data();
      if (!caller || caller.resignationDate || caller.disabled || (manager && !caller.isManager)) throw invalid;
      const old = create || staffAction ? undefined : (await tx.get(ref)).data() as LeaveRequest | undefined;
      const target = staffAction ? userId : create ? (action === "create" ? uid : input?.userId) : old?.userId;
      if (!validId(target) || (!manager && target !== uid)) throw invalid;
      const profile = users.doc(target);
      const emp = (await tx.get(profile)).data();
      if (!emp) throw invalid;
      if (action === "resign") {
        if (target === uid || emp.isManager || (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))) throw invalid;
        tx.update(profile,date ? {resignationDate:date,name:maskName(emp.name),signatureImage:FieldValue.delete(),
          fcmToken:FieldValue.delete(),resetHash:FieldValue.delete(),resetUntil:FieldValue.delete()} : {resignationDate:FieldValue.delete()});
        return;
      }
      const [rs,gs,hs] = await Promise.all([tx.get(requests.where("userId","==",target)),
        tx.get(grants.where("userId","==",target)),tx.get(db.collection("leave_portal_holidays"))]);
      const prior = rs.docs.filter(d=>d.id!==ref.id).map(d=>({...d.data(),id:d.id}) as LeaveRequest);
      const pool = gs.docs.map(d=>({...d.data(),id:d.id}) as LeaveGrant);
      const holidays = Object.assign({},...hs.docs.map(d=>d.get("holidays") || {}));
      const base = {userId:target,userName:emp.name};
      const review = {reviewedBy:me.name,reviewedById:uid,reviewedAt:now};
      let next:LeaveRequest | undefined;
      if (action === "grant") {
        if (!Number.isFinite(days) || !days || typeof reason !== "string") throw invalid;
        const grant = grants.doc();
        const row = {...base,days,remainingDays:days,grantedAt:now,grantedBy:me.name,reason};
        tx.create(grant,row);
        pool.push({...row,id:grant.id});
      } else if (create || action === "edit") {
        if (action === "edit" && (old?.status !== "pending" || old.endDate < today)) throw invalid;
        if (!input || editable.some(k => input[k] != null && !["string","boolean","number"].includes(typeof input[k]))) throw invalid;
        const fields = Object.fromEntries(editable.filter(k=>input[k] !== undefined).map(k=>[k,input[k]]));
        const r = {...old,...fields,...base,initials:emp.initials || emp.name.slice(0,2),
          createdAt:old?.createdAt ?? (action === "import" ? input.startDate+"T09:00:00.000Z" : now),
          status:create && manager ? "approved" : "pending"} as LeaveRequest;
        if (typeof r.type !== "string" || !Object.hasOwn(LEAVE_TYPE_LABELS,r.type)
          || typeof r.startDate !== "string" || typeof r.endDate !== "string" || emp.resignationDate) throw invalid;
        r.workDates = workDates(r.startDate,r.endDate,holidays);
        r.days = r.workDates.length * (r.type.startsWith("half-") ? 0.5 : 1);
        if (!r.days || r.days !== input.days) throw invalid;
        const earliest = new Date(asOf);
        if (r.type === "sick") earliest.setMonth(earliest.getMonth()-1);
        if (!manager && r.startDate < toLocalDateStr(earliest) && old?.startDate !== r.startDate) throw invalid;
        if (!manager && !["sick","reservist"].includes(r.type) && emp.joinDate &&
            r.days > calcRemainingLeave(prior,pool,target,emp.joinDate,asOf)) throw invalid;
        if (r.status === "approved") Object.assign(r,review,{reviewedBy:me.name+
          (action==="bulk" ? " (일괄신청)" : action==="import" ? " (과거 데이터 입력)" : " (자동승인)")});
        next = r;
      } else if (old) {
        const audit = {...base,requestId:ref.id,startDate:old.startDate,endDate:old.endDate,days:old.days};
        if (action === "cancel") {
          if (!reason?.trim() || !["pending","approved"].includes(old.status)
            || (old.endDate < today && !(manager && old.status === "pending"))) throw invalid;
          tx.create(db.collection("leave_portal_cancellations").doc(),{...audit,type:old.type,statusAtCancel:old.status,
            reason,cancelledBy:me.name,cancelledById:uid,cancelledAt:now});
          tx.delete(ref);
        } else if (["approved","rejected"].includes(action) && old.status === "pending") {
          next = {...old,...review,status:action,reviewNote:note || ""};
        } else if ((action==="reopen" && old.status==="rejected") || (action==="revoke" && old.status==="approved")) {
          if (old.startDate <= today) throw invalid;
          tx.create(db.collection("leave_portal_status_overrides").doc(),{...audit,action,previousStatus:old.status,
            previousReviewedBy:old.reviewedBy ?? null,previousReviewNote:old.reviewNote ?? null,note:note ?? null,
            overriddenBy:me.name,overriddenById:uid,overriddenAt:now});
          next = {...old,status:action==="reopen" ? "pending" : "rejected"};
          delete next.grantDeductions;
          delete next.reviewedBy; delete next.reviewedById; delete next.reviewedAt; delete next.reviewNote;
          if (action==="revoke") Object.assign(next,review,{reviewNote:note || ""});
        } else throw invalid;
      } else throw invalid;

      if (next?.status === "approved") {
        next.workDates ??= workDates(next.startDate,next.endDate,holidays);
        next.grantDeductions = allocate(next,prior,pool,emp.joinDate || "");
      }
      const delta = new Map<string,number>();
      for (const p of old?.status === "approved" ? old.grantDeductions ?? [] : [])
        delta.set(p.grantId,(delta.get(p.grantId) ?? 0)+p.days);
      for (const p of next?.grantDeductions ?? []) delta.set(p.grantId,(delta.get(p.grantId) ?? 0)-p.days);
      for (const [key,change] of delta) {
        const g = pool.find(g=>g.id===key);
        if (!g) continue;
        g.remainingDays = Math.min(g.days,(g.remainingDays ?? g.days)+change);
        tx.update(grants.doc(key),{remainingDays:g.remainingDays});
      }
      if (next) {
        tx.set(ref,next);
        prior.push(next);
      }
      if (!staffAction) tx.set(db.doc("leave_portal_meta/calendar"),{updatedAt:FieldValue.serverTimestamp()});
      if (emp.joinDate) tx.update(profile,{totalLeave:calcTotalLeave(emp.joinDate,asOf),
        leaveBalance:calcRemainingLeave(prior,pool,target,emp.joinDate,asOf)});
      return next;
    });
    if (result && action === "create" && !manager) {
      const admins = await users.where("isManager","==",true).select("resignationDate").get().catch(()=>null);
      await Promise.all((admins?.docs ?? []).filter(d=>!d.get("resignationDate")).map(d=>
        notify(d.id,"새 휴가 신청",me.name+"님이 "+result.days+"일간 휴가를 신청했습니다. ("+result.startDate+" ~ "+result.endDate+")","new_request",ref.id)));
    } else if (result && ["approved","rejected"].includes(action) && result.userId!==uid) {
      const label = action==="approved" ? "승인" : "반려";
      await notify(result.userId,"휴가 "+label,result.startDate+" ~ "+result.endDate+" ("+result.days+"일) 휴가가 "+label+"되었습니다.",action,ref.id);
    }
    return Response.json({ok:true});
  } catch (e) {
    if (e===invalid) return denied();
    console.error("[leave]",e);
    return Response.json({error:"휴가 처리 실패"},{status:500});
  }
}
