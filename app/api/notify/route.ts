// Notifications are emitted only by the authenticated leave transaction.
export function POST() {
  return Response.json({ok:false},{status:403});
}
