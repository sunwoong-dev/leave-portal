import { auth } from "./firebase";

export async function post(path: string, body: unknown) {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw Error("로그인이 필요합니다.");
  const res = await fetch(path, {method:"POST", headers: {
    Authorization: "Bearer " + token, "Content-Type":"application/json"
  }, body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "요청을 처리하지 못했습니다.");
  return data;
}

export async function directory() {
  const {users}: {users: Array<{id:string} & Record<string,unknown>>} = await post("/api/staff",{action:"list"});
  return { docs: users.map(row => ({id:row.id, data:()=>row})) };
}
