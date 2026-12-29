import { actor, denied, digest, validId } from "@/lib/serverAuth";
import { randomBytes } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { calcTotalLeave } from "@/lib/leaveCalc";

export async function POST(req:Request) {
  const user = await actor(req);
  if (!user) return denied();
  const {action,id,joinDate,name} = await req.json();
  const users = user.db.collection("leave_portal_users");
  if (action === "self") {
    const {username,name,joinDate,totalLeave,leaveBalance,isManager,initials,signatureImage,mustChangePassword} = user.data;
    return Response.json({username,name,joinDate,totalLeave,leaveBalance,isManager,initials,signatureImage,mustChangePassword});
  }
  if (action === "calendar") {
    const rows = await user.db.collection("leave_portal_requests").where("status","in",["approved","pending"])
      .select("userId","userName","status","type","startDate","endDate").get();
    return Response.json({events:rows.docs.filter(d=>d.get("userId")!==user.uid).map(d=>({...d.data(),id:d.id}))});
  }
  if (action === "pdf" && validId(id)) {
    const r = (await user.db.collection("leave_portal_requests").doc(id).get()).data();
    if (!r || (!user.manager && r.userId !== user.uid)) return denied();
    const applicant = (await users.doc(r.userId).get()).data();
    let reviewer;
    if (r.status === "approved") {
      reviewer = r.reviewedById ? (await users.doc(r.reviewedById).get()).data()
        : (await users.where("isManager","==",true).where("name","==",(r.reviewedBy || "").replace(/\s*\(자동승인\)$/,"")).limit(1).get()).docs[0]?.data();
    }
    return Response.json({joinDate:applicant?.joinDate,signatureImage:applicant?.signatureImage,reviewer:reviewer?.signatureImage});
  }
  if (!user.manager) return denied();
  if (action === "list") {
    const rows = await users.select("name","username","joinDate","isManager","initials","totalLeave","resignationDate","department","role").get();
    return Response.json({users:rows.docs.map(d=>({...d.data(),id:d.id}))});
  }
  if (!validId(id) || !["code","reinstate"].includes(action)) return denied();
  const target = await users.doc(id).get();
  const data = target.data();
  if (!data || (data.isManager && id !== user.uid)) return denied();
  const code = randomBytes(16).toString("hex");
  const reset = {resetHash:digest(code),resetUntil:Date.now()+15*60000};
  if (action === "reinstate") {
    if (!data.resignationDate || !name?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(joinDate)) return denied();
    const totalLeave = calcTotalLeave(joinDate);
    await target.ref.update({...reset, resignationDate:FieldValue.delete(), password:FieldValue.delete(),
      disabled:true,mustChangePassword:true,joinDate,name:name.trim(),initials:name.trim().slice(0,2),
      totalLeave,leaveBalance:totalLeave,annualLeaveYearGenerated:FieldValue.delete()}, {lastUpdateTime:target.updateTime!});
  } else {
    if (data.resignationDate) return denied();
    await target.ref.update(reset,{lastUpdateTime:target.updateTime!});
  }
  return Response.json({code});
}
