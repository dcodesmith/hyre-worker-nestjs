import { Injectable } from "@nestjs/common";
import { PinoLogger } from "nestjs-pino";
import {
  applyDerivedDraftFields,
  clearDerivedAirportFields,
  hasDraftChanged,
  shouldApplyDraftPatch,
} from "./booking-rules";
import {
  type BookingAgentLocationValidationState,
  type BookingAgentState,
  type BookingDraft,
  createDefaultLocationValidationState,
} from "./conversation.interface";

function hasAirportSourceChanged(current: BookingDraft, patched: BookingDraft): boolean {
  if (current.bookingType !== "AIRPORT_PICKUP" && patched.bookingType !== "AIRPORT_PICKUP") {
    return false;
  }
  return (
    current.bookingType !== patched.bookingType ||
    current.flightNumber !== patched.flightNumber ||
    current.pickupDate !== patched.pickupDate ||
    current.dropoffLocation !== patched.dropoffLocation
  );
}

function shouldMergeDraft(state: BookingAgentState): boolean {
  const extraction = state.extraction;
  if (!extraction || !shouldApplyDraftPatch(extraction.intent)) {
    return false;
  }
  if (
    state.inboundInteractive &&
    extraction.intent === "provide_info" &&
    state.stage !== "collecting" &&
    state.stage !== "greeting"
  ) {
    return false;
  }
  return true;
}

function buildResetFieldsForDraftChange(
  state: BookingAgentState,
  draftChanged: boolean,
): Partial<BookingAgentState> {
  if (draftChanged) {
    return {
      stage: "collecting",
      availableOptions: [],
      lastShownOptions: [],
      selectedOption: null,
      availableAddons: [],
      selectedAddonIds: [],
      addonSelectionIndex: 0,
      requiresFullTank: false,
      useCredits: 0,
      pricingPreview: null,
      statusMessage: null,
      awaitingAlternativesConfirmation: false,
    };
  }

  return {
    stage: state.stage,
    availableOptions: state.availableOptions,
    lastShownOptions: state.lastShownOptions,
    selectedOption: state.selectedOption,
    availableAddons: state.availableAddons ?? [],
    selectedAddonIds: state.selectedAddonIds ?? [],
    addonSelectionIndex: state.addonSelectionIndex ?? 0,
    requiresFullTank: state.requiresFullTank ?? false,
    useCredits: state.useCredits ?? 0,
    pricingPreview: state.pricingPreview ?? null,
    statusMessage: state.statusMessage,
    awaitingAlternativesConfirmation: state.awaitingAlternativesConfirmation ?? false,
  };
}

@Injectable()
export class MergeAction {
  constructor(private readonly logger: PinoLogger) {
    this.logger.setContext(MergeAction.name);
  }

  run(state: BookingAgentState): Partial<BookingAgentState> {
    const { extraction, draft, preferences } = state;

    if (!extraction) {
      return {};
    }

    const shouldUpdateDraft = shouldMergeDraft(state);
    const patchedDraft = shouldUpdateDraft ? { ...draft, ...extraction.draftPatch } : { ...draft };
    const airportSourceChanged = hasAirportSourceChanged(draft, patchedDraft);
    const mergeBase = airportSourceChanged ? clearDerivedAirportFields(draft) : draft;
    const baseDraft = shouldUpdateDraft
      ? { ...mergeBase, ...extraction.draftPatch }
      : { ...mergeBase };
    let newDraft = shouldUpdateDraft
      ? applyDerivedDraftFields(baseDraft, state.inboundMessage, extraction.draftPatch)
      : baseDraft;
    if (airportSourceChanged && newDraft.bookingType === "AIRPORT_PICKUP") {
      newDraft = clearDerivedAirportFields(newDraft);
    }
    if (extraction.clarificationPrompt) {
      delete newDraft.durationDays;
      delete newDraft.dropoffDate;
    }

    const newPreferences = this.mergePreferencesWithHint(preferences, extraction.preferenceHint);

    const draftChanged = extraction.intent !== "select_option" && hasDraftChanged(draft, newDraft);
    const pickupLocationChanged = draft.pickupLocation !== newDraft.pickupLocation;
    const dropoffLocationChanged = draft.dropoffLocation !== newDraft.dropoffLocation;

    this.logger.debug(
      {
        autoFilledDropoffLocation: !draft.dropoffLocation && !!newDraft.dropoffLocation,
        autoFilledDropoffDate: !draft.dropoffDate && !!newDraft.dropoffDate,
        hasPickupLocation: !!newDraft.pickupLocation,
        hasDropoffLocation: !!newDraft.dropoffLocation,
        hasFlightNumber: !!newDraft.flightNumber,
        draftChanged,
      },
      "Merge action completed",
    );

    const nextLocationValidation = this.nextLocationValidationOnDraftMerge(
      state.locationValidation,
      pickupLocationChanged,
      dropoffLocationChanged,
    );

    return {
      draft: newDraft,
      preferences: newPreferences,
      ...buildResetFieldsForDraftChange(state, draftChanged),
      locationValidation: nextLocationValidation,
    };
  }

  private mergePreferencesWithHint(
    preferences: BookingAgentState["preferences"],
    preferenceHint: string | undefined,
  ): BookingAgentState["preferences"] {
    const newPreferences = { ...preferences };
    if (!preferenceHint) {
      return newPreferences;
    }

    const normalizedHint = preferenceHint.trim().toLowerCase();

    if (normalizedHint === "cheaper" || normalizedHint === "budget") {
      newPreferences.pricePreference = "budget";
    } else if (normalizedHint === "premium" || normalizedHint === "luxury") {
      newPreferences.pricePreference = "premium";
    }

    const existingNotes = newPreferences.notes ?? [];
    newPreferences.notes = existingNotes.some(
      (note) => note.trim().toLowerCase() === normalizedHint,
    )
      ? existingNotes
      : [...existingNotes, normalizedHint];
    return newPreferences;
  }

  private nextLocationValidationOnDraftMerge(
    current: BookingAgentState["locationValidation"],
    pickupLocationChanged: boolean,
    dropoffLocationChanged: boolean,
  ): BookingAgentLocationValidationState {
    const previous = current ?? createDefaultLocationValidationState();
    return {
      pickup: pickupLocationChanged
        ? {
            status: "unvalidated",
            lastValidatedInput: null,
            normalizedAddress: null,
          }
        : previous.pickup,
      dropoff: dropoffLocationChanged
        ? {
            status: "unvalidated",
            lastValidatedInput: null,
            normalizedAddress: null,
          }
        : previous.dropoff,
    };
  }
}
