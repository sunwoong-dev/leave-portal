// Run only in a trusted terminal with the project's Admin credentials.
import { cert, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { createHash, randomBytes } from "node:crypto";
const username = process.argv[2];
if (!username || !process.stdin.isTTY || !process.stdout.isTTY) throw Error("Interactive terminal and admin username required");
const app = initializeApp({credential:cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY))});
const rows = await getFirestore(app).collection("leave_portal_users").where("username","==",username).get();
const user = rows.docs[0];
if (rows.size !== 1 || user.get("isManager") !== true || user.get("resignationDate")) throw Error("Active manager required");
const code = randomBytes(16).toString("hex");
await user.ref.update({resetHash:createHash("sha256").update(code).digest("hex"),resetUntil:Date.now()+900000},
  {lastUpdateTime:user.updateTime});
console.log("15분 동안 한 번만 사용할 수 있는 관리자 재설정 코드",code);
