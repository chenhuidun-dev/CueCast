import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { installDesktopPolish } from "./core/desktopPolish";
import { PrompterWindow } from "./windows/PrompterWindow";

installDesktopPolish();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PrompterWindow />
  </React.StrictMode>
);
