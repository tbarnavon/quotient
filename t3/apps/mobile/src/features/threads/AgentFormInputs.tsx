import { sliderStep, tidy, choose, type Of, type Value } from "@t3tools/shared/a2ui";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListSection } from "../../components/ui/ListSection";
import { SliderRow } from "../../components/ui/SliderRow";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";

type InputProps<K extends "TextField" | "Slider" | "ChoicePicker"> = {
  readonly node: Of<K>;
  readonly value: Value;
  readonly disabled: boolean;
  readonly onChange: (value: Value) => void;
};

/** Spaces an input and shows what its checks say once the user has changed it. */
export function Field(props: { readonly children: ReactNode; readonly error?: string }) {
  return (
    <View className="gap-2">
      {props.children}
      {props.error ? (
        <Text
          textRole="footnote"
          className="text-danger-foreground"
          accessibilityLiveRegion="polite"
        >
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

export function TextFieldInput({ node, value, disabled, onChange }: InputProps<"TextField">) {
  const long = node.variant === "longText";
  return (
    <>
      <Text className="font-t3-medium">{node.label}</Text>
      <AppTextInput
        accessibilityLabel={node.label}
        maxLength={512}
        value={String(value)}
        placeholder={node.placeholder}
        editable={!disabled}
        multiline={long}
        textAlignVertical={long ? "top" : "center"}
        keyboardType={node.variant === "number" ? "numeric" : "default"}
        className={long ? "min-h-28" : undefined}
        onChangeText={onChange}
      />
    </>
  );
}

export function Option(props: {
  readonly label: string;
  readonly checked: boolean;
  readonly multiple: boolean;
  readonly disabled: boolean;
  readonly first: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      className={cn(
        "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
        !props.first && "border-t border-border-subtle",
        props.disabled && "opacity-45",
      )}
      accessibilityRole={props.multiple ? "checkbox" : "radio"}
      accessibilityState={{ checked: props.checked, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <View
        className={cn(
          "size-6 items-center justify-center border-2",
          props.multiple ? "rounded-md" : "rounded-full",
          props.checked ? "border-primary bg-primary" : "border-foreground-muted",
        )}
      >
        {props.checked ? (
          <SymbolView
            name="checkmark"
            size={14}
            tintColorClassName="accent-primary-foreground"
            type="monochrome"
            weight="semibold"
          />
        ) : null}
      </View>
      <Text textRole="body" className="min-w-0 flex-1">
        {props.label}
      </Text>
    </Pressable>
  );
}

export function ChoiceInput({ node, value, disabled, onChange }: InputProps<"ChoicePicker">) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const selected = value as string[];
  const multiple = node.variant === "multipleSelection";
  const needle = query.trim().toLocaleLowerCase();
  const options = node.filterable
    ? node.options.filter((o) => o.label.toLocaleLowerCase().includes(needle))
    : node.options;
  return (
    <>
      <Text className="font-t3-medium">{node.label}</Text>
      {multiple ? (
        <Text textRole="footnote" className="text-foreground-secondary">
          {gt`Select all that apply`}
        </Text>
      ) : null}
      {node.filterable ? (
        <AppTextInput
          accessibilityLabel={gt`Search ${{ label: node.label }}`}
          placeholder={gt`Search`}
          value={query}
          autoCorrect={false}
          onChangeText={setQuery}
        />
      ) : null}
      {!options.length ? (
        <Text textRole="footnote" className="text-foreground-muted">{gt`No matches`}</Text>
      ) : node.displayStyle === "chips" ? (
        <View className="flex-row flex-wrap gap-2">
          {options.map((o) => {
            const checked = selected.includes(o.value);
            return (
              <Pressable
                key={o.value}
                className={cn(
                  "min-h-11 max-w-full flex-row items-center gap-1.5 rounded-full border px-4 py-2 active:opacity-70",
                  checked ? "border-primary bg-primary" : "border-border bg-subtle",
                  disabled && "opacity-45",
                )}
                accessibilityRole={multiple ? "checkbox" : "radio"}
                accessibilityState={{ checked, disabled }}
                disabled={disabled}
                onPress={() => onChange(choose(selected, o.value, multiple))}
              >
                {checked ? (
                  <SymbolView
                    name="checkmark"
                    size={14}
                    tintColorClassName="accent-primary-foreground"
                    type="monochrome"
                  />
                ) : null}
                <Text className={cn("shrink", checked && "text-primary-foreground")}>
                  {o.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <ListSection>
          {options.map((o, index) => (
            <Option
              key={o.value}
              first={index === 0}
              label={o.label}
              multiple={multiple}
              disabled={disabled}
              checked={selected.includes(o.value)}
              onPress={() => onChange(choose(selected, o.value, multiple))}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}

export function SliderInput({ node, value, disabled, onChange }: InputProps<"Slider">) {
  const locale = useFormattingLocale();
  return (
    <View className="rounded-2xl border border-border-subtle">
      <SliderRow
        icon="slider.horizontal.3"
        label={node.label}
        valueLabel={new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(
          Number(value),
        )}
        min={node.min ?? 0}
        max={node.max}
        step={sliderStep(node)}
        value={Number(value)}
        disabled={disabled}
        onChange={(next) => onChange(tidy(next))}
      />
    </View>
  );
}
