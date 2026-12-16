CREATE INDEX "access_keys_owner" ON "access_keys" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "artifacts_owner_created" ON "artifacts" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "calls_ended_at" ON "calls" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "catalog_snapshots_connection" ON "catalog_snapshots" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "catalog_snapshots_binding" ON "catalog_snapshots" USING btree ("binding_id");--> statement-breakpoint
CREATE INDEX "skill_installations_owner" ON "skill_installations" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "interactions_owner_status" ON "interactions" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "oauth_grants_owner" ON "oauth_grants" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "profiles_owner" ON "profiles" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "tasks_owner_created" ON "tasks" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "transfers_owner" ON "transfers" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "permission_requests_status_profile" ON "permission_requests" USING btree ("status","profile_id");--> statement-breakpoint
CREATE INDEX "permission_requests_owner" ON "permission_requests" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "temporary_grants_lookup" ON "temporary_grants" USING btree ("owner_id","profile_id","subject","expires_at");--> statement-breakpoint
CREATE INDEX "temporary_grants_owner_expires" ON "temporary_grants" USING btree ("owner_id","expires_at");--> statement-breakpoint
CREATE INDEX "connection_shares_team_share" ON "connection_shares" USING btree ("team_share_id");