CREATE TABLE "app"."user_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"display_name" text,
	"photo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_profiles_display_name_bounded" CHECK ("app"."user_profiles"."display_name" is null or (length("app"."user_profiles"."display_name") between 1 and 40)),
	CONSTRAINT "user_profiles_photo_bounded" CHECK ("app"."user_profiles"."photo" is null or (length("app"."user_profiles"."photo") <= 350000 and "app"."user_profiles"."photo" ~ '^data:image/(png|jpeg|webp).base64,'))
);
--> statement-breakpoint
ALTER TABLE "app"."user_profiles" ADD CONSTRAINT "user_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE cascade ON UPDATE no action;