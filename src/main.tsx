import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "@flaticon/flaticon-uicons/css/regular/rounded.css";
import { installFocusLog } from "./focuslog";
import { initLang } from "./i18n";
import { initTheme, installImeEnterGuard } from "./util";

initTheme();
initLang();
installImeEnterGuard();
installFocusLog(); // dev builds only: why a text field lost the focus (Settings › about)
// Native file drop is off (tauri.conf.json) so drop zones get HTML5 events; keep stray drops from navigating the webview.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
