"use client";

import { getMessaging, getToken, onMessage, MessagePayload } from "firebase/messaging";
import app from "./firebase";

const VAPID_KEY = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;

export async function requestPermissionAndGetToken(): Promise<string | null> {
  if (typeof window === "undefined" || !("Notification" in window) || !("serviceWorker" in navigator)) return null;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return null;
    const messaging = getMessaging(app);
    const workerUrl = new URL("/firebase-messaging-sw.js", window.location.origin);
    for (const name of ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId"] as const) {
      const value = app.options[name];
      if (value) workerUrl.searchParams.set(name, value);
    }
    await navigator.serviceWorker.register(workerUrl);
    const serviceWorkerRegistration = await navigator.serviceWorker.ready;
    const token = await getToken(messaging, { vapidKey: VAPID_KEY, serviceWorkerRegistration });
    return token || null;
  } catch {
    return null;
  }
}

export function onForegroundMessage(callback: (payload: MessagePayload) => void) {
  if (typeof window === "undefined") return () => {};
  try {
    const messaging = getMessaging(app);
    return onMessage(messaging, callback);
  } catch {
    return () => {};
  }
}
