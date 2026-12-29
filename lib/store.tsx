"use client";

import React, { createContext, useContext, useEffect, useReducer, useState } from "react";
import { User, LeaveRequest, LeaveGrant, LeaveType, AppNotification } from "./types";
import { db, auth } from "./firebase";
import {
  collection, doc, updateDoc, deleteField,
  onSnapshot, query, where,
} from "firebase/firestore";
import { onAuthStateChanged, signInWithCustomToken, signOut as firebaseSignOut } from "firebase/auth";
import { calcTotalLeave, currentLeaveYearStart } from "./leaveCalc";
import { grantRemainingTotal, calcUsedLeave, calcRemainingLeave } from "./grantLedger";
import { post } from "./session";

const USERS_COL = "leave_portal_users";
const REQUESTS_COL = "leave_portal_requests";
const GRANTS_COL = "leave_portal_grants";

const NOTIF_COL = "leave_portal_notifications";
const NOTIF_LOGS_COL = "leave_portal_notification_logs";
const HOLIDAYS_COL = "leave_portal_holidays";
interface State {
  currentUser: User | null;
  leaveRequests: LeaveRequest[];
  leaveGrants: LeaveGrant[];
  appNotifications: AppNotification[];
  notification: { message: string; type: "success" | "error" } | null;
  holidays: Record<string, string>;
}

type Action =
  | { type: "LOGIN"; payload: User }
  | { type: "LOGOUT" }
  | { type: "SET_LEAVE_REQUESTS"; payload: LeaveRequest[] }
  | { type: "SET_LEAVE_GRANTS"; payload: LeaveGrant[] }
  | { type: "SET_APP_NOTIFICATIONS"; payload: AppNotification[] }
  | { type: "SET_NOTIFICATION"; payload: { message: string; type: "success" | "error" } | null }
  | { type: "UPDATE_USER_BALANCE"; payload: number }
  | { type: "UPDATE_USER_SIGNATURE"; payload: string | undefined }
  | { type: "UPDATE_MUST_CHANGE_PASSWORD"; payload: boolean }
  | { type: "SET_HOLIDAYS"; payload: Record<string, string> };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "LOGIN":
      return { ...state, currentUser: action.payload };
    case "LOGOUT":
      return INITIAL_STATE;
    case "SET_LEAVE_REQUESTS":
      return { ...state, leaveRequests: action.payload };
    case "SET_LEAVE_GRANTS":
      return { ...state, leaveGrants: action.payload };
    case "SET_APP_NOTIFICATIONS":
      return { ...state, appNotifications: action.payload };
    case "SET_NOTIFICATION":
      return { ...state, notification: action.payload };
    case "UPDATE_USER_BALANCE":
      if (!state.currentUser) return state;
      return { ...state, currentUser: { ...state.currentUser, leaveBalance: action.payload } };
    case "UPDATE_USER_SIGNATURE":
      if (!state.currentUser) return state;
      return { ...state, currentUser: { ...state.currentUser, signatureImage: action.payload } };
    case "UPDATE_MUST_CHANGE_PASSWORD":
      if (!state.currentUser) return state;
      return { ...state, currentUser: { ...state.currentUser, mustChangePassword: action.payload } };
    case "SET_HOLIDAYS":
      return { ...state, holidays: action.payload };
    default:
      return state;
  }
}

const INITIAL_STATE: State = {
  currentUser: null,
  leaveRequests: [],
  leaveGrants: [],
  appNotifications: [],
  notification: null,
  holidays: {},
};

export interface SignupData {
  name: string;
  username: string;
  joinDate: string;
}

interface StoreContextType {
  state: State;
  hydrated: boolean;
  usedLeave: number;
  grantedDays: number;
  unreadCount: number;
  login: (username: string, password: string) => Promise<void>;
  signup: (username: string, password: string, data: SignupData) => Promise<{ ok: boolean; error?: string }>;
  logout: () => Promise<void>;
  clearPasswordNotice: () => void;
  deleteAccount: (password: string) => Promise<{ ok: boolean; error?: string }>;
  addLeave: (req: Omit<LeaveRequest, "id" | "createdAt">) => Promise<void>;
  addBulkLeave: (targets: { id: string; name: string }[], type: LeaveType, startDate: string, endDate: string, days: number) => Promise<void>;
  updateLeaveRequest: (id: string, updates: Partial<Omit<LeaveRequest, "id" | "createdAt">>) => Promise<void>;
  addGrant: (userId: string, userName: string, days: number, reason: string) => Promise<void>;
  updateLeaveStatus: (id: string, status: "approved" | "rejected", note?: string) => Promise<void>;
  reopenRejectedLeave: (id: string) => Promise<void>;
  revokeApprovedLeave: (id: string, note: string) => Promise<void>;
  deleteLeave: (id: string, reason: string) => Promise<void>;
  updateSignature: (imageDataUrl: string | null) => Promise<void>;
  setResignation: (userId: string, date: string | null) => Promise<void>;
  reinstateEmployee: (userId: string, newJoinDate: string, newName: string) => Promise<void>;
  showNotification: (message: string, type?: "success" | "error") => void;
  markNotificationsRead: () => Promise<void>;
}

const StoreContext = createContext<StoreContextType | null>(null);

export function makeInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return parts.map((p) => p[0]).join("").toUpperCase().slice(0, 2);
  return name.slice(0, 2).toUpperCase();
}

function buildUser(id: string, data: Record<string, unknown>): User {
  const joinDate = (data.joinDate as string) ?? "";
  const storedTotal = data.totalLeave as number | undefined;
  const totalLeave = joinDate ? calcTotalLeave(joinDate) : (storedTotal ?? 15);
  return {
    id,
    username: data.username as string,
    name: data.name as string,
    joinDate,
    totalLeave,
    leaveBalance: (data.leaveBalance as number) ?? totalLeave, // Firestore에 없으면 totalLeave로 임시 초기화
    isManager: (data.isManager as boolean) ?? false,
    initials: (data.initials as string) ?? makeInitials(data.name as string),
    signatureImage: data.signatureImage as string | undefined,
    resignationDate: data.resignationDate as string | undefined,
    mustChangePassword: !!data.mustChangePassword,
  };
}

async function loadUserSession(uid:string):Promise<User|null> {
  const data = await post("/api/staff",{action:"self"});
  return buildUser(uid,data);
}

// 서버(API Route)에서 아이디/비밀번호를 검증하고 Firebase Auth Custom Token을 받아옴
async function requestCustomToken(username: string, password: string): Promise<string> {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json()) as { ok: boolean; customToken?: string; code?: string };
  if (!data.ok || !data.customToken) {
    throw Object.assign(new Error(), { code: data.code ?? "unknown" });
  }
  return data.customToken;
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [hydrated, setHydrated] = useState(false);

  // Firebase Auth 세션 감지 — 앱 로드 시 자동 복원 + 로그인/로그아웃 상태 변화 반영.
  // Firebase SDK가 토큰 만료/갱신을 자체적으로 처리하므로 별도 만료 로직 불필요.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("leave_portal_autofill") || "{}");
      if (saved?.p) localStorage.setItem("leave_portal_autofill", JSON.stringify({u:saved.u}));
    } catch { /* Storage may be unavailable. */ }
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      try {
        if (firebaseUser) {
          const user = await loadUserSession(firebaseUser.uid);
          if (user) dispatch({ type: "LOGIN", payload: user });
          else dispatch({ type: "LOGOUT" });
        } else {
          dispatch({ type: "LOGOUT" });
        }
      } catch {
        dispatch({ type: "LOGOUT" });
      }
      setHydrated(true);
    });
    return () => unsubscribe();
  }, []);

  const [team, setTeam] = useState<LeaveRequest[]>([]);
  const current = state.currentUser;
  useEffect(() => {
    setTeam([]);
    if (!current) return;
    const scoped = (name:string) => current.isManager ? collection(db,name)
      : query(collection(db,name),where("userId","==",current.id));
    const unsubRequests = onSnapshot(scoped(REQUESTS_COL), snap => {
      dispatch({type:"SET_LEAVE_REQUESTS",payload:snap.docs.map(d=>({...d.data(),id:d.id}) as LeaveRequest)});
    });
    const unsubGrants = onSnapshot(scoped(GRANTS_COL), snap => {
      dispatch({type:"SET_LEAVE_GRANTS",payload:snap.docs.map(d=>({...d.data(),id:d.id}) as LeaveGrant)});
    });
    let version = 0;
    const unsubCalendar = current.isManager ? undefined : onSnapshot(doc(db,"leave_portal_meta","calendar"),async () => {
      const seq = ++version;
      const data = await post("/api/staff",{action:"calendar"}).catch(()=>null);
      if (seq === version && data) setTeam(data.events);
    });
    return () => { version++; unsubRequests(); unsubGrants(); unsubCalendar?.(); };
  },[current?.id,current?.isManager]);

  // 실시간 공휴일 목록 (연도별 문서 — api/cron/sync-holidays가 채움) — 하나로 병합
  useEffect(() => {
    if (!current) return;
    const unsubscribe = onSnapshot(collection(db, HOLIDAYS_COL), (snap) => {
      const merged: Record<string, string> = {};
      snap.docs.forEach((d) => {
        const yearHolidays = d.data().holidays as Record<string, string> | undefined;
        if (yearHolidays) Object.assign(merged, yearHolidays);
      });
      // 이미 저장된 옛 이름(API 공식 명칭)도 화면에서는 통용 이름으로 보이게 한다.
      for (const date of Object.keys(merged)) {
        if (merged[date] === "기독탄신일") merged[date] = "성탄절";
      }
      dispatch({ type: "SET_HOLIDAYS", payload: merged });
    });
    return () => unsubscribe();
  }, [current?.id]);

  // FCM 토큰 등록
  useEffect(() => {
    if (!state.currentUser) return;
    const userId = state.currentUser.id;
    import("./fcm").then(({ requestPermissionAndGetToken }) => {
      requestPermissionAndGetToken().then((token) => {
        if (token) updateDoc(doc(db, USERS_COL, userId), { fcmToken: token }).catch(() => {});
      });
    });
  }, [state.currentUser?.id]);

  // FCM 포그라운드 메시지 (앱 열려있을 때)
  useEffect(() => {
    if (!state.currentUser) return;
    let unsub: (() => void) | undefined;
    import("./fcm").then(({ onForegroundMessage }) => {
      unsub = onForegroundMessage((payload) => {
        const title = payload.notification?.title;
        if (title) dispatch({ type: "SET_NOTIFICATION", payload: { message: title, type: "success" } });
        // 발송 로그에 수신 확인 기록 (성공률/지연시간 측정용)
        const logId = payload.data?.logId;
        const sentAtStr = payload.data?.sentAt;
        if (logId) {
          const receivedAt = new Date().toISOString();
          const deliveryLatencyMs = sentAtStr ? Date.now() - new Date(sentAtStr).getTime() : undefined;
          updateDoc(doc(db, NOTIF_LOGS_COL, logId), {
            receivedAt,
            receivedVia: "foreground",
            ...(deliveryLatencyMs !== undefined && { deliveryLatencyMs }),
          }).catch(() => {});
        }
      }) as unknown as () => void;
    });
    return () => { unsub?.(); };
  }, [state.currentUser?.id]);

  // 인앱 알림 실시간 구독
  useEffect(() => {
    if (!state.currentUser) return;
    const userId = state.currentUser.id;
    const unsubscribe = onSnapshot(
      query(collection(db, NOTIF_COL), where("userId", "==", userId)),
      (snap) => {
        const notifs = snap.docs
          .map((d) => ({ id: d.id, ...d.data() })) as AppNotification[];
        notifs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        dispatch({ type: "SET_APP_NOTIFICATIONS", payload: notifs });
      }
    );
    return () => unsubscribe();
  }, [state.currentUser?.id]);

  // 토스트 자동 소멸
  useEffect(() => {
    if (state.notification) {
      const t = setTimeout(() => dispatch({ type: "SET_NOTIFICATION", payload: null }), 3500);
      return () => clearTimeout(t);
    }
  }, [state.notification]);

  async function login(username: string, password: string): Promise<void> {
    // 아이디/비밀번호 검증은 서버(API Route, firebase-admin)에서 수행 — 성공하면 Custom Token 발급
    const customToken = await requestCustomToken(username, password);
    const cred = await signInWithCustomToken(auth, customToken);
    const user = await loadUserSession(cred.user.uid);
    if (!user) throw Object.assign(new Error(), { code: "not_found" });
    dispatch({ type: "LOGIN", payload: user });
  }

  async function signup(
    username: string,
    password: string,
    data: SignupData
  ): Promise<{ ok: boolean; error?: string }> {
    // 아이디/이름 중복체크 + 계정 생성은 서버(API Route, firebase-admin)에서 수행 — 로그인과
    // 동일한 이유(비인증 상태에서 Firestore를 직접 읽고 쓰지 않아야 보안 규칙을 강하게 걸 수 있음)
    const res = await fetch("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, name: data.name, joinDate: data.joinDate }),
    });
    const result = (await res.json()) as { ok: boolean; code?: string };
    if (!result.ok) {
      const error =
        result.code === "username_taken" ? "이미 사용 중인 아이디입니다."
        : result.code === "name_taken" ? "이미 사용 중인 이름입니다."
        : "회원가입 중 오류가 발생했습니다.";
      return { ok: false, error };
    }

    // 가입 직후 자동 로그인 — 방금 저장한 자격 증명으로 동일한 서버 검증 경로를 그대로 태움
    try {
      const customToken = await requestCustomToken(username, password);
      const cred = await signInWithCustomToken(auth, customToken);
      const user = await loadUserSession(cred.user.uid);
      if (user) dispatch({ type: "LOGIN", payload: user });
    } catch {
      // 계정 생성 자체는 성공했으므로, 자동 로그인만 실패해도 회원가입은 성공으로 처리(로그인 페이지에서 다시 로그인하면 됨)
    }
    return { ok: true };
  }

  async function logout(): Promise<void> {
    await firebaseSignOut(auth);
  }

  async function deleteAccount(password: string): Promise<{ ok: boolean; error?: string }> {
    if (!state.currentUser) return { ok: false, error: "로그인 상태가 아닙니다." };
    try { await post("/api/auth/delete-account",{password}); }
    catch (e) {return {ok:false,error:(e as Error).message};}
    await firebaseSignOut(auth);
    return { ok: true };
  }

  async function addLeave(request:Omit<LeaveRequest,"id"|"createdAt">) {
    await post("/api/leave",{action:"create",request});
  }
  async function addBulkLeave(targets:{id:string;name:string}[], type:LeaveType,startDate:string,endDate:string,days:number) {
    for (const t of targets) await post("/api/leave",{action:"bulk",request:{
      userId:t.id,type,startDate,endDate,days,department:"",role:"",reason:"관리자 일괄 휴가"
    }});
  }
  async function updateLeaveRequest(id:string,request:Partial<LeaveRequest>) {
    await post("/api/leave",{action:"edit",id,request});
  }
  async function addGrant(userId:string,_name:string,days:number,reason:string) {
    await post("/api/leave",{action:"grant",userId,days,reason});
  }
  async function updateLeaveStatus(id:string,status:"approved"|"rejected",note?:string) {
    await post("/api/leave",{action:status,id,note});
  }
  async function deleteLeave(id:string,reason:string) {
    await post("/api/leave",{action:"cancel",id,reason});
  }
  async function reopenRejectedLeave(id:string) {
    await post("/api/leave",{action:"reopen",id});
  }
  async function revokeApprovedLeave(id:string,note:string) {
    await post("/api/leave",{action:"revoke",id,note});
  }

  async function updateSignature(imageDataUrl: string | null) {
    if (!state.currentUser) return;
    const userId = state.currentUser.id;
    await updateDoc(doc(db, USERS_COL, userId), { signatureImage: imageDataUrl ?? deleteField() });
    dispatch({ type: "UPDATE_USER_SIGNATURE", payload: imageDataUrl ?? undefined });
  }

  async function setResignation(userId:string,date:string|null) {
    await post("/api/leave",{action:"resign",userId,date});
  }
  async function reinstateEmployee(id:string,joinDate:string,name:string) {
    const {code} = await post("/api/staff",{action:"reinstate",id,joinDate,name});
    window.prompt("복직자 비밀번호 재설정 코드 (15분 동안 1회 사용, 본인에게만 전달)",code);
  }

  function showNotification(message: string, type: "success" | "error" = "success") {
    dispatch({ type: "SET_NOTIFICATION", payload: { message, type } });
  }

  async function markNotificationsRead() {
    const unread = state.appNotifications.filter((n) => !n.read);
    await Promise.all(unread.map((n) => updateDoc(doc(db, NOTIF_COL, n.id), { read: true })));
  }

  // 사용된 연차 합산 (표시용) — 병가/예비군 제외, 월차/연차 및 당해 연도 관리자 차감 집계 (부여는 다 쓰면 총에서도
  // 같이 사라지는 취급이라 사용량에 남기지 않음 — grantedDays가 그 잔여를 직접 반영)
  const usedLeave = state.currentUser
    ? calcUsedLeave(
        state.leaveRequests, state.currentUser.id,
        state.currentUser.joinDate ?? "", currentLeaveYearStart(state.currentUser.joinDate ?? ""), new Date(), state.leaveGrants,
      )
    : 0;

  // "총 연차"/"잔여"/"+N일 부여" 뱃지 공통 — 만료 안 된 부여의 "지금 남은" 일수 합계.
  // 다 쓴 부여는 0으로 떨어져 총/뱃지 어디에도 안 보인다(월차 소멸과 동일한 취급).
  const grantedDays = state.currentUser
    ? grantRemainingTotal(state.leaveGrants, state.currentUser.id)
    : 0;

  const view = React.useMemo(() => current ? {...state, currentUser:{...current,
    leaveBalance:current.joinDate ? calcRemainingLeave(state.leaveRequests,state.leaveGrants,current.id,current.joinDate) : current.leaveBalance},
    leaveRequests:current.isManager ? state.leaveRequests : [...state.leaveRequests,...team]} : state, [state,current,team]);
  const clearPasswordNotice = () => dispatch({type:"UPDATE_MUST_CHANGE_PASSWORD",payload:false});
  const unreadCount = state.appNotifications.filter((n) => !n.read).length;

  return (
    <StoreContext.Provider value={{ state:view, clearPasswordNotice, hydrated, usedLeave, grantedDays, unreadCount, login, signup, logout, deleteAccount, addLeave, addBulkLeave, updateLeaveRequest, addGrant, updateLeaveStatus, reopenRejectedLeave, revokeApprovedLeave, deleteLeave, updateSignature, setResignation, reinstateEmployee, showNotification, markNotificationsRead }}>
      {children}
      {state.notification && (
        <div className={`fixed bottom-8 right-8 px-6 py-4 rounded-xl shadow-xl flex items-center gap-3 z-50 transition-all duration-300 ${
          state.notification.type === "success"
            ? "bg-white border border-outline-variant"
            : "bg-error-container border border-error"
        }`}>
          <span className={`material-symbols-outlined ${state.notification.type === "success" ? "text-green-600" : "text-error"}`}>
            {state.notification.type === "success" ? "check_circle" : "error"}
          </span>
          <p className="text-sm font-semibold text-on-surface">{state.notification.message}</p>
        </div>
      )}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within StoreProvider");
  return ctx;
}
