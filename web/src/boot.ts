// The page's entry. A share link (/s#<secret>, docs/SHARING.md section 4.5) is opened by someone without an account:
// its page is chosen here, before any of the account's code is even loaded, since that code's start-up reads and
// clears the browser's storage (kept keys, upload notes) and sets up the session. The link page never touches it.
// Everything else is the app as always (main.tsx).
if (location.pathname === "/s") {
  import("./share/linkview").then((m) => m.start(document.getElementById("app")!));
} else {
  import("./main");
}
