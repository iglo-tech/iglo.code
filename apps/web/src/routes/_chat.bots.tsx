import { validateBotSearch } from "../components/bots/botCards.logic";
import { createFileRoute, Outlet, useMatch } from "@tanstack/react-router";
import { BotDashboardPage } from "../components/bots/BotDashboardPage";
export const Route = createFileRoute("/_chat/bots")({
  validateSearch: validateBotSearch,
  component: Bots,
});
function Bots() {
  const child = useMatch({ from: "/_chat/bots/$botId", shouldThrow: false });
  const { card } = Route.useSearch();
  return child ? <Outlet /> : <BotDashboardPage selectedCardId={card} />;
}
