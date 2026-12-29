import { actor, denied, digest, hashPassword, matches } from "@/lib/serverAuth";
import { getAdminApp } from "@/lib/firebaseAdmin";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { checkPasswordPolicy } from "@/lib/passwordPolicy";

export async function POST(req:Request) {
  const {username,name,joinDate,code,currentPassword,newPassword} = await req.json();
  if (typeof newPassword !== "string" || newPassword.length > 1024 || !checkPasswordPolicy(newPassword).valid) return denied();
  const self = currentPassword ? await actor(req) : null;
  if (!self && (typeof code !== "string" || !/^[a-f0-9]{32}$/.test(code) || typeof username !== "string")) return denied();
  const app = getAdminApp();
  const db = getFirestore(app);
  const snap = self ? await self.ref.get() : (await db.collection("leave_portal_users").where("username","==",username).limit(1).get()).docs[0];
  const data = snap?.data();
  if (!data || data.resignationDate) return denied();
  if (self ? !(await matches(currentPassword,data.password))
    : data.name !== name || data.joinDate !== joinDate || data.resetHash !== digest(code) || !(data.resetUntil > Date.now())) return denied();
  const clear = FieldValue.delete();
  await snap.ref.update({password:await hashPassword(newPassword), resetHash:clear, resetUntil:clear,
    mustChangePassword:clear, disabled:clear, ...(!self && {sessionAfter:Math.floor(Date.now()/1000)})},
    {lastUpdateTime:snap.updateTime!});
  if (!self) await getAuth(app).revokeRefreshTokens(snap.id).catch((e) => {
    if (e.code !== "auth/user-not-found") throw e;
  });
  return Response.json({ok:true});
}
