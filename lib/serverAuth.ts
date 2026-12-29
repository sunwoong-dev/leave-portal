import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getAdminApp } from "./firebaseAdmin";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
export const digest = (s:string) => createHash("sha256").update(s).digest("hex");
export async function hashPassword(pw:string) {
  const salt = randomBytes(16).toString("hex");
  const key = await derive(pw,salt,64) as Buffer;
  return "scrypt$"+salt+"$"+key.toString("hex");
}
export async function matches(pw:string, hash:unknown) {
  if (typeof pw !== "string" || !pw || pw.length > 1024 || typeof hash !== "string") return false;
  const [method,salt,key] = hash.split("$");
  if (method === "scrypt" && salt && key?.length === 128) {
    const expected = Buffer.from(key,"hex");
    return expected.length === 64 && timingSafeEqual(expected,await derive(pw,salt,64) as Buffer);
  }
  return /^[a-f0-9]{64}$/.test(hash) && timingSafeEqual(Buffer.from(hash),Buffer.from(digest(pw)));
}

export function validId(id:unknown): id is string {
  return typeof id === "string" && !!id && !id.includes("/") && id !== "." && id !== "..";
}
export const denied = () => Response.json({ok:false,error:"권한이 없거나 유효하지 않은 요청입니다."},{status:403});
export async function actor(req:Request) {
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) return null;
  const app = getAdminApp();
  const decoded = await getAuth(app).verifyIdToken(token,true).catch(()=>null);
  if (!decoded || !validId(decoded.uid)) return null;
  const db = getFirestore(app);
  const ref = db.collection("leave_portal_users").doc(decoded.uid);
  const data = (await ref.get()).data();
  if (!data || data.resignationDate || data.disabled || (data.sessionAfter && decoded.auth_time < data.sessionAfter)) return null;
  return {db,ref,uid:ref.id,manager:data.isManager === true,name:data.name, data};
}
