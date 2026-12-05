import { useState } from 'react';
import { ChevronsUpDown, Keyboard, KeyRound, LogOut, Monitor, Moon, Palette, ShieldCheck, Sun } from 'lucide-react';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { humanize } from '../lib/format.js';
import { useTheme } from '../lib/theme.jsx';
import { Avatar, DropdownMenu, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '../ui';
import { ChangePassword } from './ChangePassword.jsx';
import { openShortcuts } from './shortcutsBus.js';

/**
 * The signed-in user at the bottom of the sidebar: avatar, name and role, and a menu
 * with Change password, Security (two-step sign-in and signed-in devices), Keyboard shortcuts, the theme
 * choice, the style guide (administrators) and Sign out.
 */
export function UserMenu({ rail = false, onNavigate }) {
  const { user, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const [changing, setChanging] = useState(false);
  if (!user) return null;
  const name = user.name || user.login;
  const roles = Array.isArray(user.roles) && user.roles.length ? user.roles.map(humanize).join(', ') : 'Signed in';

  return (
    <>
      <DropdownMenu
        side="top"
        align="start"
        label="Account"
        width={232}
        trigger={
          <button type="button" className="wc-userrow">
            <Tooltip content={name} side="right" disabled={!rail}>
              <span className="wc-userrow__avatar">
                <Avatar name={name} size={24} />
              </span>
            </Tooltip>
            <span className="wc-userrow__text">
              <span className="wc-userrow__name">{name}</span>
              <span className="wc-userrow__role">{roles}</span>
            </span>
            <ChevronsUpDown className="wc-userrow__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        }
      >
        <MenuLabel>
          <span className="wc-usermenu__who">
            <span className="wc-usermenu__name">{name}</span>
            <span>Signed in as {user.login}</span>
          </span>
        </MenuLabel>
        <MenuSeparator />
        <MenuItem icon={KeyRound} onSelect={() => setChanging(true)}>
          Change password
        </MenuItem>
        <MenuItem icon={ShieldCheck} to="/account/security" onSelect={onNavigate}>
          Security
        </MenuItem>
        <MenuItem icon={Keyboard} shortcut="?" onSelect={openShortcuts}>
          Keyboard shortcuts
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>Theme</MenuLabel>
        <MenuItem icon={Monitor} checked={theme === 'system'} onSelect={() => setTheme('system')} keepOpen>
          System
        </MenuItem>
        <MenuItem icon={Sun} checked={theme === 'light'} onSelect={() => setTheme('light')} keepOpen>
          Light
        </MenuItem>
        <MenuItem icon={Moon} checked={theme === 'dark'} onSelect={() => setTheme('dark')} keepOpen>
          Dark
        </MenuItem>
        {hasRole(user, 'admin') ? (
          <>
            <MenuSeparator />
            <MenuItem icon={Palette} to="/styleguide" onSelect={onNavigate}>
              Style guide
            </MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem icon={LogOut} onSelect={logout}>
          Sign out
        </MenuItem>
      </DropdownMenu>
      <ChangePassword open={changing} onClose={() => setChanging(false)} />
    </>
  );
}
