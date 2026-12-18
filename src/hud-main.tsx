import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { installDesktopPolish } from "./core/desktopPolish";
import { HudWindow } from "./windows/HudWindow";

installDesktopPolish();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HudWindow />
  </React.StrictMode>
);
