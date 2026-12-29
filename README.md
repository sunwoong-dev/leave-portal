# Leave Portal 개발용 소스

Node.js 22에서 `npm ci`를 실행한 뒤 별도 Firebase 개발 프로젝트를 설정합니다.

1. Firebase 웹 앱을 만들고 `.env.local`에 아래 설정을 추가합니다.
2. 개발 Firestore에 `firestore.rules`를 적용합니다.
3. 해당 개발 프로젝트의 Firebase 서비스 계정 JSON을 `FIREBASE_SERVICE_ACCOUNT_KEY`에 설정합니다. 실제 키나 `.env.local`은 커밋하지 않습니다.
4. `npm run dev`로 실행합니다. 기본 주소는 http://localhost:4100 입니다.
5. `npm test`로 회귀 테스트를 실행합니다.

```dotenv
NEXT_PUBLIC_FIREBASE_API_KEY=
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=
NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID=
NEXT_PUBLIC_FIREBASE_VAPID_KEY=
FIREBASE_SERVICE_ACCOUNT_KEY=
HOLIDAY_API_SERVICE_KEY=
CRON_SECRET=
```

웹 푸시에는 Firebase Cloud Messaging의 VAPID 키가 필요합니다. 공휴일 동기화에는 공휴일 API 키를 사용합니다.
