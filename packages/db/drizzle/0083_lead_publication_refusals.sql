CREATE TABLE "app"."lead_publication_refusals" (
	"intent_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"dispatch_id" text NOT NULL,
	"preparation_ref" text NOT NULL,
	"device_id" text NOT NULL,
	"code" text NOT NULL,
	"reason_code" text NOT NULL,
	"refusal_id" text NOT NULL,
	"refused_at" text,
	"evidence" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lead_publication_refusals_intent_id_subject_pk" PRIMARY KEY("intent_id","subject"),
	CONSTRAINT "lead_publication_refusals_subject_valid" CHECK (("app"."lead_publication_refusals"."subject" = 'lead' and "app"."lead_publication_refusals"."code" = 'PI_LEAD_PUBLICATION_REFUSED') or ("app"."lead_publication_refusals"."subject" ~ '^dlg_[0-9A-HJKMNP-TV-Z]{26}$' and "app"."lead_publication_refusals"."code" = 'PI_CHILD_PUBLICATION_REFUSED')),
	CONSTRAINT "lead_publication_refusals_digest_valid" CHECK ("app"."lead_publication_refusals"."refusal_id" ~ '^sha256:[a-f0-9]{64}$'),
	CONSTRAINT "lead_publication_refusals_reason_valid" CHECK ("app"."lead_publication_refusals"."reason_code" ~ '^[A-Z][A-Z0-9_]{2,63}$')
);
--> statement-breakpoint
ALTER TABLE "app"."lead_publication_refusals" ADD CONSTRAINT "lead_publication_refusals_intent_id_lead_turn_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "app"."lead_turn_intents"("id") ON DELETE restrict ON UPDATE no action;