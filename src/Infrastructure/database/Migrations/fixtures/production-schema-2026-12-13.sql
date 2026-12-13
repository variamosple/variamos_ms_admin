-- Structure of the admin tables in production on PostgreSQL 18.7, after
-- migration 0045 (deployed on 2026-12-10, REP-2026-12-10-008), read on
-- 2026-12-13 from the copy of the development kit (VariamosDB built on
-- 2026-12-12): pg_dump 18.7 --schema-only --no-owner --no-privileges of the
-- 32 tables of the admin in variamos (map of the tables, ADR-0090), no row
-- but the history of the migrations. Left out: the SET and \restrict lines,
-- the comments, and the trigger kit_grant_new_permission of the kit. Added
-- first, as a per-table dump leaves them out: the enum type of bugs, the four
-- sequences no column owns, and the three trigger functions. The statistics
-- functions are left out: they read the tables of other services. The schema
-- name is replaced by the tests (EV-79, lot 5).
CREATE TYPE variamos.enum_bugs_priority AS ENUM ('low', 'medium', 'high', 'critical');
CREATE SEQUENCE variamos.bug_attachments_id_seq;
CREATE SEQUENCE variamos.bug_notes_id_seq;
CREATE SEQUENCE variamos.bug_status_logs_id_seq;
CREATE SEQUENCE variamos.permission_id_seq;
CREATE OR REPLACE FUNCTION variamos.admin_access_logs_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
   BEGIN
     IF TG_OP = 'DELETE'
        AND OLD."occurred_at" < now() - interval '6 months' THEN
       RETURN OLD;
     END IF;
     RAISE EXCEPTION 'The access journal is append-only'
       USING ERRCODE = 'insufficient_privilege';
   END
   $function$
;
CREATE OR REPLACE FUNCTION variamos.admin_activity_logs_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
   BEGIN
     IF TG_OP = 'DELETE'
        AND OLD."occurred_at" < now() - interval '1 year' THEN
       RETURN OLD;
     END IF;
     RAISE EXCEPTION 'The activity journal is append-only'
       USING ERRCODE = 'insufficient_privilege';
   END
   $function$
;
CREATE OR REPLACE FUNCTION variamos.insert_user_role()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  role_ids jsonb;
BEGIN
  SELECT c."value" INTO role_ids FROM variamos."configurations" c
   WHERE c."key" = 'security.roles.sign_up_role_ids';
  IF role_ids IS NULL OR jsonb_typeof(role_ids) <> 'array' THEN
    RAISE WARNING 'insert_user_role: security.roles.sign_up_role_ids is missing or not a list, the new account gets no role';
    RETURN NEW;
  END IF;
  INSERT INTO variamos."user_role" ("user_id", "role_id")
  SELECT DISTINCT NEW."id", e.value::text::numeric::integer
    FROM jsonb_array_elements(role_ids) AS e(value)
   WHERE jsonb_typeof(e.value) = 'number'
     AND e.value::text::numeric BETWEEN 1 AND 2147483647
     AND e.value::text::numeric = trunc(e.value::text::numeric)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$function$
;

CREATE TABLE variamos.permission (
    id integer DEFAULT nextval('variamos.permission_id_seq'::regclass) NOT NULL,
    name text NOT NULL,
    CONSTRAINT permission_name_format CHECK ((name ~ '^([a-z0-9-]+::)?[a-z0-9-]+::[a-z0-9-]+$'::text))
);

CREATE TABLE variamos.admin_access_logs (
    id bigint NOT NULL,
    occurred_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    event character varying(32) NOT NULL,
    outcome character varying(16) NOT NULL,
    reason character varying(64),
    user_id text,
    ip character varying(64),
    method character varying(8),
    path character varying(255),
    status_code smallint,
    CONSTRAINT admin_access_logs_outcome_check CHECK (((outcome)::text = ANY (ARRAY[('success'::character varying)::text, ('failed'::character varying)::text])))
);

CREATE SEQUENCE variamos.admin_access_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.admin_access_logs_id_seq OWNED BY variamos.admin_access_logs.id;

CREATE TABLE variamos.admin_activity_logs (
    id bigint NOT NULL,
    occurred_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    actor_id text,
    action character varying(64) NOT NULL,
    entity_type character varying(32) NOT NULL,
    entity_id character varying(255),
    outcome character varying(16) NOT NULL,
    error_code character varying(64),
    before jsonb,
    after jsonb,
    transaction_id character varying(64),
    CONSTRAINT admin_activity_logs_outcome_check CHECK (((outcome)::text = ANY (ARRAY[('success'::character varying)::text, ('failed'::character varying)::text])))
);

CREATE SEQUENCE variamos.admin_activity_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.admin_activity_logs_id_seq OWNED BY variamos.admin_activity_logs.id;

CREATE TABLE variamos.admin_known_devices (
    user_id text NOT NULL,
    device_hash character(64) NOT NULL,
    first_seen_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_seen_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.admin_migrations (
    name character varying(255) NOT NULL
);

CREATE TABLE variamos.bug_assignees (
    bug_id uuid NOT NULL,
    user_id text NOT NULL,
    assigned_by text,
    assigned_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.bug_attachments (
    id integer DEFAULT nextval('variamos.bug_attachments_id_seq'::regclass) NOT NULL,
    file_path text NOT NULL,
    file_type text NOT NULL,
    bug_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.bug_notes (
    id integer DEFAULT nextval('variamos.bug_notes_id_seq'::regclass) NOT NULL,
    bug_id uuid NOT NULL,
    body text NOT NULL,
    author_id text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    kind text DEFAULT 'comment'::text NOT NULL,
    CONSTRAINT bug_notes_kind_check CHECK ((kind = ANY (ARRAY['comment'::text, 'audit'::text])))
);

CREATE TABLE variamos.bug_status_logs (
    id integer DEFAULT nextval('variamos.bug_status_logs_id_seq'::regclass) NOT NULL,
    action text NOT NULL,
    comment text,
    bug_id uuid NOT NULL,
    operator_id text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.bugs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    priority variamos.enum_bugs_priority DEFAULT 'medium'::variamos.enum_bugs_priority NOT NULL,
    category text,
    status text DEFAULT 'pending'::text NOT NULL,
    reporter_email text,
    created_by_id text,
    github_repo text,
    git_issue_number integer,
    github_creator text,
    github_html_url text,
    github_assignee text,
    github_created_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    component text,
    original_title text,
    original_description text,
    CONSTRAINT bugs_component_check CHECK ((component = ANY (ARRAY['language'::text, 'model'::text, 'microservice'::text, 'admin'::text, 'other'::text])))
);

CREATE TABLE variamos.configurations (
    id integer NOT NULL,
    key character varying(100) NOT NULL,
    value jsonb NOT NULL,
    type character varying(30) NOT NULL,
    category character varying(50) NOT NULL,
    requires_mfa boolean DEFAULT false,
    is_secret boolean DEFAULT false,
    environment_scope character varying(20) DEFAULT 'all'::character varying,
    is_read_only boolean DEFAULT false,
    target_services character varying(50)[] NOT NULL,
    description text,
    updated_by character varying(100),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE variamos.configurations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.configurations_id_seq OWNED BY variamos.configurations.id;

CREATE TABLE variamos.country (
    code character varying(2) NOT NULL,
    name character varying(64) NOT NULL,
    latitude numeric NOT NULL,
    longitude numeric NOT NULL,
    code3 character varying(3)
);

CREATE TABLE variamos.guest_secret (
    guest_id text NOT NULL,
    secret_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_used_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT guest_secret_hash_check CHECK ((secret_hash ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE variamos.microservice_audit_logs (
    id bigint NOT NULL,
    service_name character varying(100) NOT NULL,
    action_type character varying(50) NOT NULL,
    details jsonb NOT NULL,
    performed_by character varying(100) NOT NULL,
    created_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE variamos.microservice_audit_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.microservice_audit_logs_id_seq OWNED BY variamos.microservice_audit_logs.id;

CREATE TABLE variamos.microservice_daily_stats (
    id bigint NOT NULL,
    service_name character varying(100) NOT NULL,
    stat_date date NOT NULL,
    uptime_percentage numeric(5,2) NOT NULL,
    avg_latency_ms integer NOT NULL,
    total_checks integer NOT NULL,
    successful_checks integer NOT NULL,
    degraded_checks integer NOT NULL,
    failed_checks integer NOT NULL,
    created_at timestamp with time zone
);

CREATE SEQUENCE variamos.microservice_daily_stats_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.microservice_daily_stats_id_seq OWNED BY variamos.microservice_daily_stats.id;

CREATE TABLE variamos.microservice_health_logs (
    id bigint NOT NULL,
    service_name character varying(100) NOT NULL,
    status character varying(20) NOT NULL,
    response_time_ms integer NOT NULL,
    http_status_code integer,
    error_message text,
    checked_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE variamos.microservice_health_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.microservice_health_logs_id_seq OWNED BY variamos.microservice_health_logs.id;

CREATE TABLE variamos.page_visit (
    page_id character varying(48) NOT NULL,
    organization character varying(128) DEFAULT 'NO_DATA'::character varying,
    user_id text,
    visit_date date DEFAULT CURRENT_DATE NOT NULL,
    country_code character varying(2),
    visited_at timestamp with time zone DEFAULT to_timestamp(((floor((EXTRACT(epoch FROM now()) / (900)::numeric)) * (900)::numeric))::double precision)
);

CREATE TABLE variamos.password_reset_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    token_hash character varying(64) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.role (
    id integer NOT NULL,
    name text NOT NULL
);

CREATE TABLE variamos.role_permission (
    role_id integer NOT NULL,
    permission_id integer NOT NULL
);

ALTER TABLE variamos.role ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME variamos.roles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE variamos.scheduled_configuration_changes (
    id integer NOT NULL,
    config_key character varying(100) NOT NULL,
    previous_value jsonb NOT NULL,
    new_value jsonb NOT NULL,
    base_updated_at timestamp with time zone,
    due_at timestamp with time zone NOT NULL,
    status character varying(20) DEFAULT 'scheduled'::character varying NOT NULL,
    reason text,
    created_by character varying(100) NOT NULL,
    updated_by character varying(100),
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT scheduled_configuration_changes_status_check CHECK (((status)::text = ANY (ARRAY[('scheduled'::character varying)::text, ('applied'::character varying)::text, ('cancelled'::character varying)::text, ('conflict'::character varying)::text, ('refused'::character varying)::text])))
);

CREATE SEQUENCE variamos.scheduled_configuration_changes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE variamos.scheduled_configuration_changes_id_seq OWNED BY variamos.scheduled_configuration_changes.id;

CREATE TABLE variamos."user" (
    id text NOT NULL,
    "user" text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    country_code character varying(10),
    is_enabled boolean DEFAULT true NOT NULL,
    is_deleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login timestamp with time zone,
    password character varying(255)
);

CREATE TABLE variamos.user_display_preferences (
    user_id text NOT NULL,
    time_zone character varying(64),
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.user_google_identity (
    google_sub character varying(255) NOT NULL,
    user_id text NOT NULL,
    linked_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.user_mfa (
    user_id text NOT NULL,
    secret_encrypted text NOT NULL,
    enabled_at timestamp with time zone,
    last_used_step bigint,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.user_mfa_recovery_code (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    code_hash character varying(64) NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.user_mfa_trusted_device (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    token_hash character varying(64) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE variamos.user_role (
    user_id text NOT NULL,
    role_id integer NOT NULL
);

CREATE TABLE variamos.user_session_cutoff (
    user_id text NOT NULL,
    cutoff_at timestamp with time zone NOT NULL
);

CREATE TABLE variamos.user_visit (
    user_id text NOT NULL,
    country_code character varying(2),
    visit_date date NOT NULL
);

CREATE TABLE variamos.visits_summary (
    page_id text NOT NULL,
    unique_visits bigint DEFAULT 0 NOT NULL,
    visits bigint DEFAULT 0 NOT NULL,
    visits_date date NOT NULL
);

CREATE TABLE variamos.yearly_visits_summary (
    count bigint NOT NULL,
    visit_year date NOT NULL,
    country_code character varying(2)
);

ALTER TABLE ONLY variamos.admin_access_logs ALTER COLUMN id SET DEFAULT nextval('variamos.admin_access_logs_id_seq'::regclass);

ALTER TABLE ONLY variamos.admin_activity_logs ALTER COLUMN id SET DEFAULT nextval('variamos.admin_activity_logs_id_seq'::regclass);

ALTER TABLE ONLY variamos.configurations ALTER COLUMN id SET DEFAULT nextval('variamos.configurations_id_seq'::regclass);

ALTER TABLE ONLY variamos.microservice_audit_logs ALTER COLUMN id SET DEFAULT nextval('variamos.microservice_audit_logs_id_seq'::regclass);

ALTER TABLE ONLY variamos.microservice_daily_stats ALTER COLUMN id SET DEFAULT nextval('variamos.microservice_daily_stats_id_seq'::regclass);

ALTER TABLE ONLY variamos.microservice_health_logs ALTER COLUMN id SET DEFAULT nextval('variamos.microservice_health_logs_id_seq'::regclass);

ALTER TABLE ONLY variamos.scheduled_configuration_changes ALTER COLUMN id SET DEFAULT nextval('variamos.scheduled_configuration_changes_id_seq'::regclass);

ALTER TABLE ONLY variamos.admin_access_logs
    ADD CONSTRAINT admin_access_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.admin_activity_logs
    ADD CONSTRAINT admin_activity_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.admin_known_devices
    ADD CONSTRAINT admin_known_devices_pkey PRIMARY KEY (user_id, device_hash);

ALTER TABLE ONLY variamos.admin_migrations
    ADD CONSTRAINT admin_migrations_pkey PRIMARY KEY (name);

ALTER TABLE ONLY variamos.bug_assignees
    ADD CONSTRAINT bug_assignees_pkey PRIMARY KEY (bug_id, user_id);

ALTER TABLE ONLY variamos.bug_attachments
    ADD CONSTRAINT bug_attachments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.bug_notes
    ADD CONSTRAINT bug_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.bug_status_logs
    ADD CONSTRAINT bug_status_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.bugs
    ADD CONSTRAINT bugs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.configurations
    ADD CONSTRAINT configurations_key_key UNIQUE (key);

ALTER TABLE ONLY variamos.configurations
    ADD CONSTRAINT configurations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.country
    ADD CONSTRAINT country_pkey PRIMARY KEY (code);

ALTER TABLE ONLY variamos.guest_secret
    ADD CONSTRAINT guest_secret_pkey PRIMARY KEY (guest_id);

ALTER TABLE ONLY variamos.microservice_audit_logs
    ADD CONSTRAINT microservice_audit_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.microservice_daily_stats
    ADD CONSTRAINT microservice_daily_stats_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.microservice_daily_stats
    ADD CONSTRAINT microservice_daily_stats_service_date_key UNIQUE (service_name, stat_date);

ALTER TABLE ONLY variamos.microservice_health_logs
    ADD CONSTRAINT microservice_health_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY variamos.permission
    ADD CONSTRAINT permission_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.role_permission
    ADD CONSTRAINT role_permission_pkey PRIMARY KEY (role_id, permission_id);

ALTER TABLE ONLY variamos.role
    ADD CONSTRAINT role_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.scheduled_configuration_changes
    ADD CONSTRAINT scheduled_configuration_changes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.user_display_preferences
    ADD CONSTRAINT user_display_preferences_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY variamos.user_google_identity
    ADD CONSTRAINT user_google_identity_pkey PRIMARY KEY (google_sub);

ALTER TABLE ONLY variamos.user_google_identity
    ADD CONSTRAINT user_google_identity_user_id_key UNIQUE (user_id);

ALTER TABLE ONLY variamos.user_mfa
    ADD CONSTRAINT user_mfa_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY variamos.user_mfa_recovery_code
    ADD CONSTRAINT user_mfa_recovery_code_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.user_mfa_recovery_code
    ADD CONSTRAINT user_mfa_recovery_code_user_id_code_hash_key UNIQUE (user_id, code_hash);

ALTER TABLE ONLY variamos.user_mfa_trusted_device
    ADD CONSTRAINT user_mfa_trusted_device_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.user_mfa_trusted_device
    ADD CONSTRAINT user_mfa_trusted_device_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY variamos."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);

ALTER TABLE ONLY variamos.user_role
    ADD CONSTRAINT user_role_pkey PRIMARY KEY (user_id, role_id);

ALTER TABLE ONLY variamos.user_session_cutoff
    ADD CONSTRAINT user_session_cutoff_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY variamos.user_visit
    ADD CONSTRAINT user_visit_pkey PRIMARY KEY (user_id, visit_date);

ALTER TABLE ONLY variamos.visits_summary
    ADD CONSTRAINT visits_summary_pkey PRIMARY KEY (page_id, visits_date);

ALTER TABLE ONLY variamos.yearly_visits_summary
    ADD CONSTRAINT yearly_visits_summary_pkey PRIMARY KEY (count, visit_year);

CREATE INDEX admin_access_logs_ip_idx ON variamos.admin_access_logs USING btree (ip, occurred_at);

CREATE INDEX admin_access_logs_occurred_at_idx ON variamos.admin_access_logs USING btree (occurred_at);

CREATE INDEX admin_access_logs_user_idx ON variamos.admin_access_logs USING btree (user_id, occurred_at);

CREATE INDEX admin_activity_logs_actor_idx ON variamos.admin_activity_logs USING btree (actor_id);

CREATE INDEX admin_activity_logs_entity_idx ON variamos.admin_activity_logs USING btree (entity_type, entity_id);

CREATE INDEX admin_activity_logs_occurred_at_idx ON variamos.admin_activity_logs USING btree (occurred_at);

CREATE INDEX admin_known_devices_last_seen_idx ON variamos.admin_known_devices USING btree (last_seen_at);

CREATE INDEX bug_assignees_assigned_by_idx ON variamos.bug_assignees USING btree (assigned_by);

CREATE INDEX bug_assignees_user_idx ON variamos.bug_assignees USING btree (user_id);

CREATE INDEX bug_attachments_bug_id_idx ON variamos.bug_attachments USING btree (bug_id);

CREATE INDEX bug_notes_author_id_idx ON variamos.bug_notes USING btree (author_id);

CREATE INDEX bug_notes_bug_id_idx ON variamos.bug_notes USING btree (bug_id);

CREATE INDEX bug_status_logs_bug_id_idx ON variamos.bug_status_logs USING btree (bug_id);

CREATE INDEX bug_status_logs_operator_id_idx ON variamos.bug_status_logs USING btree (operator_id);

CREATE INDEX bugs_created_by_id_idx ON variamos.bugs USING btree (created_by_id);

CREATE UNIQUE INDEX bugs_github_repo_issue_number_key ON variamos.bugs USING btree (github_repo, git_issue_number);

CREATE INDEX bugs_status_created_at_idx ON variamos.bugs USING btree (status, created_at);

CREATE INDEX guest_secret_last_used_idx ON variamos.guest_secret USING btree (last_used_at);

CREATE INDEX idx_configurations_category ON variamos.configurations USING btree (category);

CREATE INDEX idx_configurations_env ON variamos.configurations USING btree (environment_scope);

CREATE INDEX microservice_health_logs_service_checked_idx ON variamos.microservice_health_logs USING btree (service_name, checked_at);

CREATE INDEX page_visit_idx ON variamos.page_visit USING btree (page_id, country_code, visit_date) WITH (deduplicate_items='true');

CREATE INDEX page_visit_visit_date_idx ON variamos.page_visit USING btree (visit_date);

CREATE INDEX page_visit_visited_at_idx ON variamos.page_visit USING btree (visited_at) WHERE (visited_at IS NOT NULL);

CREATE INDEX password_reset_tokens_user_id_idx ON variamos.password_reset_tokens USING btree (user_id);

CREATE INDEX scheduled_configuration_changes_due ON variamos.scheduled_configuration_changes USING btree (due_at) WHERE ((status)::text = 'scheduled'::text);

CREATE UNIQUE INDEX scheduled_configuration_changes_one_planned ON variamos.scheduled_configuration_changes USING btree (config_key) WHERE ((status)::text = 'scheduled'::text);

CREATE UNIQUE INDEX user_email_lower_key ON variamos."user" USING btree (lower(email)) WHERE (NOT is_deleted);

CREATE INDEX user_mfa_trusted_device_user_id_idx ON variamos.user_mfa_trusted_device USING btree (user_id);

CREATE INDEX yearly_visits_summary_idx ON variamos.yearly_visits_summary USING btree (country_code, visit_year DESC) WITH (deduplicate_items='true');

CREATE TRIGGER admin_access_logs_no_change BEFORE DELETE OR UPDATE ON variamos.admin_access_logs FOR EACH ROW EXECUTE FUNCTION variamos.admin_access_logs_append_only();

CREATE TRIGGER admin_access_logs_no_truncate BEFORE TRUNCATE ON variamos.admin_access_logs FOR EACH STATEMENT EXECUTE FUNCTION variamos.admin_access_logs_append_only();

CREATE TRIGGER admin_activity_logs_no_change BEFORE DELETE OR UPDATE ON variamos.admin_activity_logs FOR EACH ROW EXECUTE FUNCTION variamos.admin_activity_logs_append_only();

CREATE TRIGGER admin_activity_logs_no_truncate BEFORE TRUNCATE ON variamos.admin_activity_logs FOR EACH STATEMENT EXECUTE FUNCTION variamos.admin_activity_logs_append_only();

CREATE TRIGGER after_insert_user AFTER INSERT ON variamos."user" FOR EACH ROW EXECUTE FUNCTION variamos.insert_user_role();

ALTER TABLE ONLY variamos.admin_known_devices
    ADD CONSTRAINT admin_known_devices_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_assignees
    ADD CONSTRAINT bug_assignees_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES variamos."user"(id) ON DELETE SET NULL;

ALTER TABLE ONLY variamos.bug_assignees
    ADD CONSTRAINT bug_assignees_bug_id_fkey FOREIGN KEY (bug_id) REFERENCES variamos.bugs(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_assignees
    ADD CONSTRAINT bug_assignees_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_attachments
    ADD CONSTRAINT fk_bug_attachments_bug FOREIGN KEY (bug_id) REFERENCES variamos.bugs(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_notes
    ADD CONSTRAINT fk_bug_notes_author FOREIGN KEY (author_id) REFERENCES variamos."user"(id) ON DELETE SET NULL;

ALTER TABLE ONLY variamos.bug_notes
    ADD CONSTRAINT fk_bug_notes_bug FOREIGN KEY (bug_id) REFERENCES variamos.bugs(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_status_logs
    ADD CONSTRAINT fk_bug_status_logs_bug FOREIGN KEY (bug_id) REFERENCES variamos.bugs(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.bug_status_logs
    ADD CONSTRAINT fk_bug_status_logs_operator FOREIGN KEY (operator_id) REFERENCES variamos."user"(id) ON DELETE SET NULL;

ALTER TABLE ONLY variamos.page_visit
    ADD CONSTRAINT page_visit_country_fk FOREIGN KEY (country_code) REFERENCES variamos.country(code);

ALTER TABLE ONLY variamos.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.role_permission
    ADD CONSTRAINT permission_fkey FOREIGN KEY (permission_id) REFERENCES variamos.permission(id);

ALTER TABLE ONLY variamos.role_permission
    ADD CONSTRAINT role_fkey FOREIGN KEY (role_id) REFERENCES variamos.role(id);

ALTER TABLE ONLY variamos.scheduled_configuration_changes
    ADD CONSTRAINT scheduled_configuration_changes_config_key_fkey FOREIGN KEY (config_key) REFERENCES variamos.configurations(key) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_display_preferences
    ADD CONSTRAINT user_display_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_google_identity
    ADD CONSTRAINT user_google_identity_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_mfa_recovery_code
    ADD CONSTRAINT user_mfa_recovery_code_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_mfa_trusted_device
    ADD CONSTRAINT user_mfa_trusted_device_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_mfa
    ADD CONSTRAINT user_mfa_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY variamos.user_role
    ADD CONSTRAINT user_role_role_id_fkey FOREIGN KEY (role_id) REFERENCES variamos.role(id);

ALTER TABLE ONLY variamos.user_role
    ADD CONSTRAINT user_role_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id);

ALTER TABLE ONLY variamos.user_session_cutoff
    ADD CONSTRAINT user_session_cutoff_user_id_fkey FOREIGN KEY (user_id) REFERENCES variamos."user"(id) ON DELETE CASCADE;

INSERT INTO variamos.admin_migrations (name) VALUES
  ('0001-baseline'),
  ('0002-account-lockout-keys'),
  ('0003-user-mfa'),
  ('0004-mfa-trusted-devices'),
  ('0005-admin-activity-logs'),
  ('0006-admin-access-logs'),
  ('0007-bug-assignees'),
  ('0008-bug-severity-component'),
  ('0009-health-log-indexes'),
  ('0010-security-alert-keys'),
  ('0011-bug-schedule-keys'),
  ('0012-laboratory-access-permission'),
  ('0013-bug-issue-unique-index'),
  ('0014-permission-name-format'),
  ('0015-versioned-functions'),
  ('0016-absolute-instants'),
  ('0017-google-identity'),
  ('0018-usage-metrics'),
  ('0019-scheduled-configuration-changes'),
  ('0020-user-preferences'),
  ('0021-user-display-preferences'),
  ('0022-health-check-interval-key'),
  ('0023-health-check-interval-category'),
  ('0024-service-alert-keys'),
  ('0025-visit-history'),
  ('0026-usage-overview'),
  ('0027-account-creation-day'),
  ('0028-sign-ins-by-hour'),
  ('0029-configuration-create-permission'),
  ('0030-visits-by-hour'),
  ('0031-visit-day-index'),
  ('0032-anonymous-visits'),
  ('0033-known-devices'),
  ('0034-bug-original-report'),
  ('0035-protected-roles'),
  ('0036-bug-note-kind'),
  ('0037-guest-secret'),
  ('0038-yearly-visits-country-code'),
  ('0039-foreign-key-indexes'),
  ('0040-activity-logs-permission'),
  ('0041-user-email-lower-unique'),
  ('0042-user-session-cutoff'),
  ('0043-service-actions-by-account'),
  ('0044-route-permissions'),
  ('0045-sign-up-roles-from-key');
