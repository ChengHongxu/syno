import type { ComponentPropsWithoutRef } from "react";
import { buildRouteHref, navigate, type Route } from "./router.ts";

type Props = Omit<ComponentPropsWithoutRef<"a">, "href"> & { to: Route };

export function AppLink({ to, onClick, target, download, ...props }: Props) {
  const href = buildRouteHref(to);
  return (
    <a
      {...props}
      href={href}
      target={target}
      download={download}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
            (target && target !== "_self") || (download !== undefined && download !== false)) return;
        onClick?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        navigate(href);
      }}
    />
  );
}
