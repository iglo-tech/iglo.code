import { createFileRoute, Outlet, useMatch } from "@tanstack/react-router";
import { BotDashboardPage } from "../components/bots/BotDashboardPage";
export const Route = createFileRoute("/_chat/bots")({ component: Bots });
function Bots() {
  const child = useMatch({ from: "/_chat/bots/$botId", shouldThrow: false });
  return child ? <Outlet /> : <BotDashboardPage />;
}
