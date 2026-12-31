import Docker from "dockerode";
import EnvVars from "#src/common/EnvVars.js";
import {
  MailServiceInstance,
  NotificationClientInstance,
} from "./CompositionAdapters.js";
import { AccessHierarchyRepositoryImpl } from "./DataProviders/AccessControl/AccessHierarchyRepository.js";
import { SecurityAlertRecipientRepository } from "./DataProviders/AccessControl/SecurityAlertRecipientRepository.js";
import { AccessJournalRepositoryImpl } from "./DataProviders/Activity/AccessJournalRepository.js";
import { ActivityJournalRepositoryImpl } from "./DataProviders/Activity/ActivityJournalRepository.js";
import { KnownDeviceRepositoryImpl } from "./DataProviders/Activity/KnownDeviceRepository.js";
import { BugAssigneeRepositoryImpl } from "./DataProviders/Bug/BugAssigneeRepository.js";
import { BugAttachmentRepositoryImpl } from "./DataProviders/Bug/BugAttachmentRepository.js";
import { BugNoteRepositoryImpl } from "./DataProviders/Bug/BugNoteRepository.js";
import { BugQueryRepositoryImpl } from "./DataProviders/Bug/BugQueryRepository.js";
import { BugRepositoryImpl } from "./DataProviders/Bug/BugRepository.js";
import { ConfigurationRepositoryImpl } from "./DataProviders/Configuration/ConfigurationRepository.js";
import { SecretConfigurationValue } from "./DataProviders/Configuration/SecretConfigurationValue.js";
import { CountriesRepositoryImpl } from "./DataProviders/Countries/CountriesRepository.js";
import {
  EXPIRY_RULES,
  ExpiredRowsRepositoryImpl,
} from "./DataProviders/Maintenance/ExpiredRowsRepository.js";
import { MetricsRepositoryImpl } from "./DataProviders/Metrics/MetricsRepository.js";
import { ContainerResourceSampler } from "./DataProviders/MicroService/ContainerResourceSampler.js";
import { dockerOptionsOf } from "./DataProviders/MicroService/dockerOptions.js";
import { HealthLogStatistics } from "./DataProviders/MicroService/HealthLogStatistics.js";
import { MicroServiceConfigRepositoryImpl } from "./DataProviders/MicroService/MicroServiceConfigRepository.js";
import { MicroServiceControlRepositoryImpl } from "./DataProviders/MicroService/MicroServiceControlRepository.js";
import { MicroServiceRepositoryImpl } from "./DataProviders/MicroService/MicroServiceRepository.js";
import { PermissionRepositoryImpl } from "./DataProviders/Permission/PermissionRepository.js";
import { RolePermissionRepositoryImpl } from "./DataProviders/Role/RolePermissionRepository.js";
import { RoleRepositoryImpl } from "./DataProviders/Role/RoleRepository.js";
import { SessionCutoffRepositoryImpl } from "./DataProviders/Session/SessionCutoffRepository.js";
import { GuestSecretRepositoryImpl } from "./DataProviders/User/GuestSecretRepository.js";
import { UserPasswordRepositoryImpl } from "./DataProviders/User/UserPasswordRepository.js";
import { UserRepositoryImpl } from "./DataProviders/User/UserRepository.js";
import { UserRoleRepositoryImpl } from "./DataProviders/User/UserRoleRepository.js";
import { UserSignInRepositoryImpl } from "./DataProviders/User/UserSignInRepository.js";
import { VisitRepositoryImpl } from "./DataProviders/Visit/VisitRepository.js";
import { VisitRetentionRepositoryImpl } from "./DataProviders/Visit/VisitRetentionRepository.js";
import { TOP_PERMISSION } from "./Domain/AccessControl/AccessHierarchyUseCase.js";
import { NewDeviceAlerts } from "./Domain/Activity/NewDeviceAlerts.js";
import {
  isSecurityAlertPolicyKey,
  SecurityAlertPolicyService,
} from "./Domain/Activity/SecurityAlertPolicyService.js";
import {
  SecurityAlertDetector,
  watchedAccessJournal,
  watchedActivityJournal,
} from "./Domain/Activity/SecurityAlerts.js";
import type { BugRepositories } from "./Domain/Bug/Repository/BugRepositories.js";
import type { MicroServiceRepositories } from "./Domain/MicroService/Repository/MicroServiceRepositories.js";
import { AccountPasswordService } from "./Domain/User/Service/AccountPasswordService.js";
import { PasswordHashingCostService } from "./Domain/User/Service/PasswordHashingCostService.js";
import type { UserRepositories } from "./Domain/User/UserRepositories.js";
import { JsonLogger } from "./Infrastructure/Logging/JsonLogger.js";
import { ConfigEventPublisherImpl } from "./Infrastructure/Messaging/ConfigEventPublisher.js";
import { SecurityAlertNotifier } from "./Infrastructure/Notification/SecurityAlertNotifier.js";
import {
  AesGcmSecretCipher,
  parseEncryptionKey,
} from "./Infrastructure/Security/AesGcmSecretCipher.js";
import { BcryptPasswordHasher } from "./Infrastructure/Security/BcryptPasswordHasher.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "./Infrastructure/VariamosORM.js";

// Secret configurations are encrypted at rest (T-13, EV-78 lot 2); without
// a valid key they cannot be changed (a malformed key is reported, or stops
// production, before the server starts: checkSecrets)
const configEncryptionKey = parseEncryptionKey(
  EnvVars.Auth.APP.CONFIG_ENCRYPTION_KEY,
);
export const SecretConfigurationValueInstance = new SecretConfigurationValue(
  new AesGcmSecretCipher(configEncryptionKey),
);

// Repositories
// Health check statistics and retention, read by the screens and the collector
export const HealthLogStatisticsInstance = new HealthLogStatistics(
  VARIAMOS_ORM,
  DB_SCHEMA,
);

const DOCKER_OPTIONS = dockerOptionsOf({
  host: EnvVars.DOCKER.HOST,
  socketPath: EnvVars.DOCKER.SOCKET_PATH,
});

// One repository per subject of the monitoring
// CPU and memory of the running monitored containers, read every 30 s by
// the background jobs (EV-86 lot 2)
export const ContainerResourceSamplerInstance = new ContainerResourceSampler(
  new Docker(DOCKER_OPTIONS),
);

export const MicroServiceRepositoriesInstance = {
  services: new MicroServiceRepositoryImpl({
    docker: DOCKER_OPTIONS,
    statistics: HealthLogStatisticsInstance,
    resources: ContainerResourceSamplerInstance,
  }),
  control: new MicroServiceControlRepositoryImpl({
    docker: DOCKER_OPTIONS,
  }),
  configuration: new MicroServiceConfigRepositoryImpl(),
} satisfies MicroServiceRepositories;

// Also names the roles given to guests and new accounts (EV-144 lot 2)
export const AccessHierarchyRepositoryInstance =
  new AccessHierarchyRepositoryImpl();
export const RoleRepositoryInstance = new RoleRepositoryImpl(
  AccessHierarchyRepositoryInstance,
);
export const RolePermissionRepositoryInstance =
  new RolePermissionRepositoryImpl();
export const UserRoleRepositoryInstance = new UserRoleRepositoryImpl();
export const PermissionRepositoryInstance = new PermissionRepositoryImpl();
export const VisitRepositoryInstance = new VisitRepositoryImpl();
export const CountriesRepositoryInstance = new CountriesRepositoryImpl();
export const MetricsRepositoryInstance = new MetricsRepositoryImpl();
// One repository per subject of the bug tracker
export const BugRepositoriesInstance: BugRepositories = {
  bugs: new BugRepositoryImpl(),
  queries: new BugQueryRepositoryImpl(),
  attachments: new BugAttachmentRepositoryImpl(),
  notes: new BugNoteRepositoryImpl(),
  assignees: new BugAssigneeRepositoryImpl(),
};
export const ConfigurationRepositoryInstance = new ConfigurationRepositoryImpl(
  SecretConfigurationValueInstance,
);
// security.bcrypt_salt_rounds, read at each hash; BCRYPT_SALT_ROUNDS as fallback
const PasswordHasherInstance = new BcryptPasswordHasher(
  new PasswordHashingCostService(
    ConfigurationRepositoryInstance,
    EnvVars.Auth.APP.BCRYPT_SALT_ROUNDS,
  ),
);
const SessionCutoffRepositoryInstance = new SessionCutoffRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
// One repository per subject of the accounts
export const UserRepositoriesInstance = {
  accounts: new UserRepositoryImpl(),
  signIn: new UserSignInRepositoryImpl(PasswordHasherInstance),
  passwords: new UserPasswordRepositoryImpl(
    PasswordHasherInstance,
    SessionCutoffRepositoryInstance,
  ),
  // Table user_session_cutoff
  sessions: SessionCutoffRepositoryInstance,
} satisfies UserRepositories;
// Whether a password opens an account: decided in the domain (EV-98)
export const AccountPasswordServiceInstance = new AccountPasswordService(
  UserRepositoriesInstance.signIn,
  PasswordHasherInstance,
  JsonLogger,
);
export const ConfigEventPublisherInstance = new ConfigEventPublisherImpl();
// Administration operations (T-24): table admin_activity_logs, append-only
export const ActivityJournalInstance = new ActivityJournalRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
// Sign-ins, locks and refused requests (T-24): table admin_access_logs
export const AccessJournalInstance = new AccessJournalRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
// Visits past six months: made anonymous in page_visit, deleted from user_visit
export const VisitRetentionInstance = new VisitRetentionRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
// Secrets handed to the guests (EV-146, SEC-14): table guest_secret
export const GuestSecretInstance = new GuestSecretRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
// Tables that grew without bound, purged with the journals (EV-148, INF-18)
export const ExpiredRowsInstances = EXPIRY_RULES.map(
  (rule) => new ExpiredRowsRepositoryImpl(VARIAMOS_ORM, DB_SCHEMA, rule),
);
// Browsers seen on each account (EV-88, 2026-11-17): table admin_known_devices
export const KnownDeviceInstance = new KnownDeviceRepositoryImpl(
  VARIAMOS_ORM,
  DB_SCHEMA,
);
const SecurityAlertRecipients = new SecurityAlertRecipientRepository(
  TOP_PERMISSION,
);
const SecurityAlertPolicyServiceInstance = new SecurityAlertPolicyService(
  ConfigurationRepositoryInstance,
  JsonLogger,
);
ConfigEventPublisherInstance.addListener((config) => {
  if (isSecurityAlertPolicyKey(config.key.getValue())) {
    SecurityAlertPolicyServiceInstance.invalidate();
  }
});
// Security alerts: both journals are watched; alerts go to the accounts
// holding the top permission, in the app and by mail; a sign-in from a new
// browser and a new address mails the account itself
const SecurityAlertDetectorInstance = new SecurityAlertDetector({
  policyProvider: SecurityAlertPolicyServiceInstance,
  recipients: SecurityAlertRecipients,
  notifier: new SecurityAlertNotifier(
    NotificationClientInstance,
    MailServiceInstance,
    JsonLogger,
  ),
  journal: ActivityJournalInstance,
  logger: JsonLogger,
  protectedRoles: () => AccessHierarchyRepositoryInstance.getProtectedRoles(),
  newDevices: new NewDeviceAlerts({
    devices: KnownDeviceInstance,
    addresses: AccessJournalInstance,
    emails: KnownDeviceInstance,
    administrators: SecurityAlertRecipients,
    mailService: MailServiceInstance,
    journal: ActivityJournalInstance,
  }),
});
export const WatchedActivityJournal = watchedActivityJournal(
  ActivityJournalInstance,
  SecurityAlertDetectorInstance,
);
export const WatchedAccessJournal = watchedAccessJournal(
  AccessJournalInstance,
  SecurityAlertDetectorInstance,
);
