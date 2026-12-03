import {
  MenuToggle,
  type MenuToggleElement,
  Select,
  SelectList,
  SelectOption,
  TextInputGroup,
  TextInputGroupMain,
} from "@patternfly/react-core";
import { useId, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { BotInstance } from "../types";
import { effectiveState } from "../utils";

export default function InstanceSelector({
  instances,
  currentId,
}: {
  instances: BotInstance[];
  currentId?: string;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string>();
  const filter = query.trim().toLowerCase();
  const matches = instances.filter((inst) =>
    [inst.instance_id, inst.handle, inst.jira_label].some((value) =>
      value?.toLowerCase().includes(filter),
    ),
  );
  const tab = pathname.match(/^\/instances\/[^/]+\/(.+)$/)?.[1] || "tasks";
  const options = [
    ...(!filter
      ? [
          { key: "global", label: "All instances", to: "/tasks" },
          { key: "overview", label: "Overview", to: "/instances" },
        ]
      : []),
    ...matches.map((inst) => ({
      key: `instance:${inst.instance_id}`,
      label: [inst.instance_id, inst.handle, inst.jira_label, effectiveState(inst).toUpperCase()]
        .filter(Boolean)
        .join(" — "),
      to: `/instances/${encodeURIComponent(inst.instance_id)}/${tab}`,
    })),
  ];
  const activeIndex = options.findIndex((option) => option.key === activeKey);
  const optionId = (index: number) => `${listId}-${index}`;
  const close = () => {
    setIsOpen(false);
    setQuery("");
    setActiveKey(undefined);
  };
  const select = (key: string | number | undefined) => {
    const option = options.find((candidate) => candidate.key === key);
    if (!option) return;
    close();
    input.current?.focus();
    navigate(option.to);
  };

  return (
    <Select
      variant="typeahead"
      isOpen={isOpen}
      selected={currentId ? `instance:${currentId}` : "global"}
      onSelect={(_event, key) => select(key)}
      onOpenChange={(open) => !open && close()}
      toggle={(toggleRef: React.Ref<MenuToggleElement>) => (
        <MenuToggle
          ref={toggleRef}
          variant="typeahead"
          aria-label="Toggle instance options"
          isExpanded={isOpen}
          onClick={() => {
            if (isOpen) close();
            else setIsOpen(true);
            input.current?.focus();
          }}
        >
          <TextInputGroup isPlain>
            <TextInputGroupMain
              innerRef={input}
              role="combobox"
              aria-label="Search instances by name, handle, or Jira label"
              aria-controls={isOpen ? listId : undefined}
              aria-activedescendant={isOpen && activeIndex >= 0 ? optionId(activeIndex) : undefined}
              isExpanded={isOpen}
              inputProps={{ autoComplete: "off", "aria-autocomplete": "list" }}
              placeholder={isOpen ? "Name, handle, or Jira label" : currentId || "All instances"}
              value={query}
              onClick={() => setIsOpen(true)}
              onChange={(_event, value) => {
                setQuery(value);
                setIsOpen(true);
                setActiveKey(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setIsOpen(true);
                  if (!options.length) return;
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  const next =
                    activeIndex < 0
                      ? step === 1
                        ? 0
                        : options.length - 1
                      : (activeIndex + step + options.length) % options.length;
                  setActiveKey(options[next].key);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  if (!isOpen) setIsOpen(true);
                  else if (activeIndex >= 0) select(options[activeIndex].key);
                  else if (options.length === 1) select(options[0].key);
                }
              }}
            />
          </TextInputGroup>
        </MenuToggle>
      )}
    >
      <SelectList id={listId} aria-label="Instances">
        {options.map((option, index) => (
          <SelectOption
            key={option.key}
            id={optionId(index)}
            value={option.key}
            isFocused={activeIndex === index}
          >
            {option.label}
          </SelectOption>
        ))}
        {!options.length && <SelectOption isAriaDisabled>No matching instances</SelectOption>}
      </SelectList>
    </Select>
  );
}
