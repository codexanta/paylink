/* ============================================================
   PayLink public runtime config — same origin frontend + backend
   Firebase web config is public by design; service account secrets stay on server.
   ============================================================ */
window.PL_CONFIG = {
  apiBase: location.origin,
  directBase: location.origin,
  rtdb: "https://fifa-score-e40b2-default-rtdb.firebaseio.com/paylink",
  // RTDB template key → safe local renderer (raw RTDB HTML is never executed)
  templatePages: {
    classic: "/pay.html",
    bkash_v1: "/bkashv1.html",
    bkashv1: "/bkashv1.html"
  },
  firebaseConfig: {
    apiKey: "AIzaSyCzpE8kCWlqe_GTMTkIxAfEdmZKE4tB-cY",
    authDomain: "fifa-score-e40b2.firebaseapp.com",
    databaseURL: "https://fifa-score-e40b2-default-rtdb.firebaseio.com",
    projectId: "fifa-score-e40b2",
    storageBucket: "fifa-score-e40b2.firebasestorage.app",
    messagingSenderId: "184413074538",
    appId: "1:184413074538:web:36478b7235c22673120613"
  }
};
