import { useGT } from "gt-react";
import { ChevronDownIcon, CloudIcon } from "lucide-react";
import { useRef } from "react";
import { GitHubIcon } from "../Icons";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

export function GitHubProjectMenu({ repository }: { repository: string }) {
  const gt = useGT();
  const anchor = useRef<HTMLDivElement>(null);
  const repo = {
    label: gt`Open on GitHub`,
    href: `https://github.com/${repository}`,
    Icon: GitHubIcon,
  };
  const codespaces = {
    label: gt`Open in GitHub Codespaces`,
    href: `https://codespaces.new/${repository}?quickstart=1`,
    Icon: CloudIcon,
  };
  return (
    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS} ref={anchor}>
      <ThreadDetailsControl
        part="primary"
        render={<a href={repo.href} target="_blank" rel="noopener noreferrer" />}
      >
        <GitHubIcon aria-hidden="true" className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>{repo.label}</span>
      </ThreadDetailsControl>
      <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      <Menu>
        <MenuTrigger
          render={<ThreadDetailsControl part="secondary" aria-label={gt`GitHub actions`} />}
        >
          <ChevronDownIcon aria-hidden="true" className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
        </MenuTrigger>
        <MenuPopup anchor={anchor} align="end" className="min-w-(--anchor-width)">
          {[repo, codespaces].map(({ href, label, Icon }) => (
            <MenuItem
              key={href}
              render={<a href={href} target="_blank" rel="noopener noreferrer" />}
            >
              <Icon aria-hidden="true" />
              <MenuItemLabel>{label}</MenuItemLabel>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}
