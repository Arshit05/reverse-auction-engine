// Form field with label, hint and error (U02). Ids, names and labels are what the tests and screen readers use.
import type { FieldErrors } from '../pages/setup/format.ts';

export function Field(props: {
  label: string;
  name: string;
  errors: FieldErrors;
  type?: string;
  autoComplete?: string;
  maxLength?: number;
  inputMode?: 'decimal' | 'numeric';
  multiline?: boolean;
  optional?: boolean;
  hint?: string;
  defaultValue?: string;
  autoFocus?: boolean;
}) {
  const { label, name, errors, multiline, optional, hint, ...input } = props;
  const message = new Map(Object.entries(errors)).get(name);
  const shared = {
    id: name,
    name,
    required: !optional,
    'aria-invalid': message ? true : undefined,
    'aria-describedby': [hint ? `${name}-hint` : '', message ? `${name}-error` : ''].filter(Boolean).join(' ') || undefined,
  };
  const hintEl = hint && (
    <span id={`${name}-hint`} className="hint">
      {hint}
    </span>
  );
  const errorEl = message && (
    <span id={`${name}-error`} className="error">
      <span className="visually-hidden">Error: </span>
      {message}
    </span>
  );
  if (input.type === 'checkbox') {
    return (
      <div className="field field--check">
        <div className="field__row">
          <input {...shared} {...input} />
          <label htmlFor={name}>{label}</label>
        </div>
        {hintEl}
        {errorEl}
      </div>
    );
  }
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      {hintEl}
      {multiline ? <textarea {...shared} maxLength={input.maxLength} /> : <input {...shared} {...input} />}
      {errorEl}
    </div>
  );
}

export type Choice = { value: string; title: string; description: string };

/** Radio group shown as selectable cards, each with a short description. */
export function ChoiceCards(props: { legend: string; name: string; choices: Choice[]; errors: FieldErrors; defaultValue?: string }) {
  const { legend, name, choices, errors, defaultValue } = props;
  const message = new Map(Object.entries(errors)).get(name);
  return (
    <fieldset className="choice-group" aria-describedby={message ? `${name}-error` : undefined}>
      <legend>{legend}</legend>
      <div className="choice-cards">
        {choices.map((choice) => (
          <label className="choice-card" key={choice.value}>
            <input type="radio" name={name} value={choice.value} defaultChecked={choice.value === defaultValue} required />
            <span className="choice-card__title">{choice.title}</span>
            <span className="choice-card__desc">{choice.description}</span>
          </label>
        ))}
      </div>
      {message && (
        <span id={`${name}-error`} className="error">
          <span className="visually-hidden">Error: </span>
          {message}
        </span>
      )}
    </fieldset>
  );
}
