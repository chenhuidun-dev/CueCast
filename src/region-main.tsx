import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { installDesktopPolish } from "./core/desktopPolish";
import { RegionSelectorWindow } from "./windows/RegionSelectorWindow";

installDesktopPolish();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <RegionSelectorWindow />
  </React.StrictMode>
);
