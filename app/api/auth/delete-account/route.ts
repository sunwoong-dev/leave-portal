import { actor, matches, denied } from "@/lib/serverAuth";
import { getAuth } from "firebase-admin/auth";
import { getAdminApp } from "@/lib/firebaseAdmin";

export async function POST(req:Request) {
  const user = await actor(req);
  if (!user) return denied();
  const {password} = await req.json();
  const snap = await user.ref.get();
  if (!(await matches(password,snap.data()?.password))) return Response.json({ok:false,error:"비밀번호가 올바르지 않습니다."},{status:401});
  await user.ref.delete({lastUpdateTime:snap.updateTime!});
  await getAuth(getAdminApp()).deleteUser(user.uid).catch(()=>{});
  return Response.json({ok:true});
}
