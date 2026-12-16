import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { translationsReady } from "./ui/i18n";
import "./index.css";

void translationsReady.then(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
