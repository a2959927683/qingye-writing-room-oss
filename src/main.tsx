import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/motion.css";
import "./styles/app.css";
import "./styles/responsive.css";
import "./styles/themes/night.css";
import "./styles/themes/ink.css";
import "./styles/themes/space.css";
import "./styles/themes/seasalt.css";
import "./styles/theme-transitions.css";
import "./styles/interface-polish.css";
import "./styles/studio.css";
import "./styles/layout-rhythm.css";
import { App } from "./App";

const root = document.getElementById("root");
if (!root) throw new Error("缺少根节点");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
