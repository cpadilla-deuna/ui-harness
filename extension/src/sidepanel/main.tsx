import { createRoot } from "react-dom/client";
import { loadSettings } from "../shared/settings";
import { Panel } from "./Panel";
import "./panel.css";

const settings = await loadSettings();
const root = document.getElementById("root");
if (root) createRoot(root).render(<Panel initialSettings={settings} />);
