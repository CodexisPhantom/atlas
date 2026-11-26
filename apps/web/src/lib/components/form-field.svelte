<script lang="ts">
    import type { AnyFieldApi } from "@tanstack/svelte-form";
    import type { HTMLInputAttributes } from "svelte/elements";
    import * as Field from "#lib/components/ui/field/index.js";
    import { Input } from "#lib/components/ui/input/index.js";

    let {
        field,
        label,
        type = "text",
        autocomplete,
        description,
        placeholder,
    }: {
        field: AnyFieldApi;
        label: string;
        type?: "text" | "email" | "password";
        autocomplete?: HTMLInputAttributes["autocomplete"];
        description?: string;
        placeholder?: string;
    } = $props();

    const errors = $derived(
        field.state.meta.isTouched ? field.state.meta.errors : [],
    );
</script>

<Field.Field class="border-red-500" data-invalid={errors.length > 0}>
    <Field.Label for={field.name}>{label}</Field.Label>
    <Input
        id={field.name}
        name={field.name}
        {type}
        {autocomplete}
        {placeholder}
        aria-invalid={errors.length > 0}
        value={field.state.value}
        onblur={field.handleBlur}
        oninput={(e) => field.handleChange(e.currentTarget.value)}
    />
    {#if description}<Field.Description>{description}</Field.Description>{/if}
    <Field.Error {errors} />
</Field.Field>
