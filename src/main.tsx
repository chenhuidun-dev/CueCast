import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { installDesktopPolish } from "./core/desktopPolish";
import { StudioWindow } from "./windows/StudioWindow";

installDesktopPolish();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StudioWindow />
  </React.StrictMode>
);
