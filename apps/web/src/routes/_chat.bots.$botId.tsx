import { validateBotSearch } from "../components/bots/botCards.logic";
import { createFileRoute } from "@tanstack/react-router";
import { BotDashboardPage } from "../components/bots/BotDashboardPage";
export const Route = createFileRoute("/_chat/bots/$botId")({
  validateSearch: validateBotSearch,
  component: Dashboard,
});
function Dashboard() {
  const { botId } = Route.useParams();
  const { card } = Route.useSearch();
  return <BotDashboardPage selectedCardId={card} botId={botId} />;
}
