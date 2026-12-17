import { translationsReady } from "./ui/i18n";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { prepareStartupScreen } from "./ui/startup-screen";

const revealApp = prepareStartupScreen();

void translationsReady.then(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App revealApp={revealApp} />
    </React.StrictMode>,
  );
});
