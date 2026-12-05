import { useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  adminApiBasePath,
  adminBasePath,
  canManageAdminRole,
  slugPattern,
  type AdminRole,
  type AdminUserDto,
  type AdminUsersResponseDto,
  type ManagedAdminRole
} from "@imageshow/shared/browser";
import { useAuthSessionQuery } from "../../../hooks/useAuthSession.js";
import { SplitActionButton } from "../../../components/actions/SplitActionButton.js";
import { api, isApiClientError } from "../../../lib/api/client.js";
import { AdminIcon } from "../../../components/icon/AdminIcon.js";
import { AsyncActionButton } from "../../../components/actions/AsyncActionButton.js";
import { StableButtonLabel } from "../../../components/data-display/StableButtonLabel.js";
import { WorkspaceScrollBody } from "../../../components/layout/WorkspaceScrollBody.js";
import { WorkspaceToolbar } from "../../../components/layout/WorkspaceToolbar.js";
import { useWorkspaceToolbarCollapse } from "../../../hooks/useWorkspaceToolbarCollapse.js";
import { WorkspaceToolbarScrollbar } from "../../../components/layout/WorkspaceToolbarScrollbar.js";
import { ConfirmDialog } from "../../../components/dialog/ConfirmDialog.js";
import { DialogFrame } from "../../../components/dialog/DialogFrame.js";
import { slugFormatHint } from "../../../components/form/slug-format.js";
import { queryKeys } from "../../../lib/api/query-keys.js";
import { copyTextToClipboard } from "../../../lib/ui/clipboard.js";
import { reportAdminUiError } from "../../../lib/ui/error-reporting.js";
import { PasswordInput } from "../../../components/form/PasswordInput.js";
import { SlugChip } from "../../../components/data-display/SlugChip.js";
import { WorkspaceHeader } from "../../../components/layout/WorkspaceHeader.js";
import {
  generateAdminPassword,
  isValidAdminPassword,
  passwordPolicyHint
} from "../../../lib/auth/password.js";
import { QueryErrorState } from "../../../components/feedback/QueryErrorState.js";
import { useAsyncActionStatus } from "../../../hooks/useAsyncActionStatus.js";
import { FieldError } from "../../../components/form/FieldError.js";
import "../../../styles/admin/entity.css";

const roleLabels = {
  super: "超级管理员",
  admin: "站点管理员",
  image: "图片管理员"
} satisfies Record<AdminRole, string>;

const generatePasswordPresentation = {
  idle: { icon: "shuffle-line", label: "生成随机密码" },
  pending: { icon: "shuffle-line", label: "正在生成密码" },
  success: { icon: "check-line", label: "密码生成成功" },
  error: { icon: "close-line", label: "密码复制失败" }
} as const;

const resetPasswordPresentation = {
  idle: { icon: "key-2-line", label: "重置密码" },
  pending: { icon: "key-2-line", label: "重置中" },
  success: { icon: "check-line", label: "重置成功" },
  error: { icon: "close-line", label: "重置失败" }
} as const;

export function UserAdmin() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { data: auth } = useAuthSessionQuery();
  const permissions = auth?.authenticated ? auth.permissions : [];
  const canAppointAdmin = canManageAdminRole(permissions, "admin");
  const {
    data,
    error: listError,
    isError: listFailed,
    isFetching,
    refetch
  } = useQuery<AdminUsersResponseDto>({
    queryKey: [...queryKeys.users, auth?.authenticated && auth.role],
    queryFn: ({ signal }) => api(`${adminApiBasePath}/users`, { signal })
  });
  const users = data?.items ?? [];
  const refresh = () => client.invalidateQueries({ queryKey: queryKeys.users });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const [mutation, setMutation] = useState<"" | "delete">("");
  const [createError, setCreateError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<AdminUserDto | null>(null);
  const [resetting, setResetting] = useState<AdminUserDto | null>(null);
  const resetPasswordTriggerRef = useRef<HTMLButtonElement | null>(null);
  const createAction = useAsyncActionStatus({ resultDurationMs: null });
  const generatePasswordStatus = useAsyncActionStatus();
  const workspaceToolbarRef = useWorkspaceToolbarCollapse();
  const usernameInvalid = username.length > 0 && !slugPattern.test(username);
  const usernameError = usernameInvalid ? slugFormatHint : createError;
  const usernameValid = username.trim().length > 0 && slugPattern.test(username.trim());
  const passwordInvalid = password.length > 0 && !isValidAdminPassword(password);
  const createFormBusy =
    Boolean(mutation)
      || createAction.pending
      || generatePasswordStatus.pending;

  const createDisabled = createFormBusy || !usernameValid || !isValidAdminPassword(password);
  const create = async (role: ManagedAdminRole) => {
    const name = username.trim();
    if (createDisabled) return;
    if (users.some((user) => user.username === name)) {
      setCreateError("用户名已存在");
      return;
    }

    setCreateError("");
    await createAction.run(async () => {
      try {
        await api(`${adminApiBasePath}/users`, {
          method: "POST",
          body: JSON.stringify({ username: name, password, role })
        });
        setUsername("");
        setPassword("");
        await refresh();
        return true;
      } catch (error) {
        reportAdminUiError("user_admin.create", error);
        setCreateError(
          isApiClientError(error) && (error.status === 409 || error.code === "username_taken")
            ? "用户名已存在"
            : "管理员创建失败，请稍后重试"
        );
        return false;
      }
    });
  };

  const generatePassword = async () => {
    if (mutation || createAction.pending || generatePasswordStatus.pending) return;
    const pwd = generateAdminPassword();
    setPassword(pwd);
    const name = username.trim();
    await generatePasswordStatus.run(async () => {
      try {
        await copyTextToClipboard(`用户名：${name}\n密码：${pwd}`);
        return true;
      } catch (error) {
        reportAdminUiError("user_admin.copy_generated_password", error);
        return false;
      }
    });
  };

  const remove = async () => {
    if (!confirmDelete) return false;
    setMutation("delete");
    try {
      await api(`${adminApiBasePath}/users/${encodeURIComponent(confirmDelete.username)}/delete`, {
        method: "POST"
      });
      await refresh();
      return true;
    } catch (err) {
      reportAdminUiError("user_admin.delete", err);
      return false;
    } finally {
      setMutation("");
    }
  };

  const createLabel = (
    <>
      <AdminIcon name="user-add-line" />
      <StableButtonLabel idle="新建图片管理员" busyText="新建中" busy={createAction.pending} />
    </>
  );

  return (
    <section
      ref={workspaceToolbarRef}
      className="workspace workspace-contained workspace-has-toolbar"
    >
      <WorkspaceHeader
        title="用户管理"
        description={`共 ${users.length} 个管理员${isFetching ? " · 加载中" : ""}`}
      />
      <WorkspaceToolbar>
        <form
          className="admin-create-form user-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            void create("image");
          }}
        >
          <div className="admin-create-field entity-slug-field">
            <input
              className="entity-create-slug"
              value={username}
              onChange={(event) => {
                setUsername(event.target.value.toLowerCase());
                setCreateError("");
              }}
              placeholder="用户名"
              disabled={createFormBusy}
              maxLength={32}
              autoComplete="off"
              aria-invalid={Boolean(usernameError)}
            />
            <FieldError message={usernameError} announce />
          </div>
          <div className="user-create-credentials">
            <div className="admin-create-field user-password-field">
              <PasswordInput
                value={password}
                onChange={setPassword}
                placeholder={`密码（${passwordPolicyHint}）`}
                disabled={createFormBusy}
                maxLength={128}
                autoComplete="new-password"
                ariaInvalid={passwordInvalid}
              />
              <FieldError message={passwordInvalid ? passwordPolicyHint : null} />
            </div>
            <AsyncActionButton
              type="button"
              className="button secondary"
              status={generatePasswordStatus.status}
              presentation={generatePasswordPresentation}
              disabled={createFormBusy}
              onClick={() => void generatePassword()}
            />
          </div>
          {canAppointAdmin ? (
            <SplitActionButton
              mainClassName="button secondary"
              menuLabel="更多新建方式"
              mainType="submit"
              disabled={createDisabled}
              minMenuWidth={192}
              items={[{
                id: "admin",
                label: "新建站点管理员",
                icon: "user-add-line",
                onSelect: () => void create("admin")
              }]}
            >
              {createLabel}
            </SplitActionButton>
          ) : (
            <button className="button secondary" type="submit" disabled={createDisabled}>
              {createLabel}
            </button>
          )}
        </form>
      </WorkspaceToolbar>
      <WorkspaceScrollBody>
        <div className="entity-admin-grid">
          {users.map((user) => (
            <UserCard
              key={user.username}
              user={user}
              isSelf={auth?.authenticated === true && auth.username === user.username}
              canManage={canManageAdminRole(permissions, user.role)}
              onChangeOwnPassword={() => void navigate(`${adminBasePath}/account`)}
              onResetPassword={(trigger) => {
                resetPasswordTriggerRef.current = trigger;
                setResetting(user);
              }}
              onDelete={() => setConfirmDelete(user)}
            />
          ))}
          {listFailed && (
            <QueryErrorState
              error={listError}
              onRetry={() => void refetch()}
              reportContext="user_admin.load"
            />
          )}
          {!listFailed && !users.length && !isFetching && <p className="muted">还没有管理员</p>}
        </div>
      </WorkspaceScrollBody>
      {confirmDelete && (
        <ConfirmDialog
          title="删除管理员"
          description={`删除${roleLabels[confirmDelete.role]}「${confirmDelete.username}」，该账号将无法再登录，此操作无法撤销。`}
          confirmLabel="删除"
          requireFinalConfirmation
          pendingIcon="delete-bin-5-line"
          busy={mutation === "delete"}
          onClose={() => setConfirmDelete(null)}
          onConfirm={remove}
        />
      )}
      {resetting && (
        <ResetPasswordModal
          user={resetting}
          returnFocusRef={resetPasswordTriggerRef}
          onClose={() => setResetting(null)}
          onError={(error) => reportAdminUiError("user_admin.reset_password", error)}
        />
      )}
      <WorkspaceToolbarScrollbar />
    </section>
  );
}

function UserCard({
  user,
  isSelf,
  canManage,
  onChangeOwnPassword,
  onResetPassword,
  onDelete
}: {
  user: AdminUserDto;
  isSelf: boolean;
  canManage: boolean;
  onChangeOwnPassword: () => void;
  onResetPassword: (trigger: HTMLButtonElement) => void;
  onDelete: () => void;
}) {
  return (
    <div className={`entity-card user-card${user.role === "super" ? " is-pinned" : ""}`}>
      <div className="entity-card-row">
        <SlugChip value={user.username} ariaLabel="用户名" />
        <span className={`role-badge role-${user.role}`}>
          {roleLabels[user.role]}
        </span>
      </div>
      <div className="entity-card-foot">
        <button
          className="icon"
          type="button"
          title={isSelf ? "修改自己的密码" : "重置密码"}
          disabled={!isSelf && !canManage}
          onClick={isSelf ? onChangeOwnPassword : (event) => onResetPassword(event.currentTarget)}
        >
          <AdminIcon name="key-2-line" />
        </button>
        <span className="user-delete-action" title={canManage ? undefined : "不能删除"}>
          <button
            className={canManage ? "icon danger-button is-subtle" : "icon"}
            type="button"
            title={canManage ? "删除管理员" : "不能删除"}
            disabled={!canManage}
            onClick={onDelete}
          >
            <AdminIcon name="delete-bin-6-line" />
          </button>
        </span>
      </div>
    </div>
  );
}

function ResetPasswordModal({
  user,
  returnFocusRef,
  onClose,
  onError
}: {
  user: AdminUserDto;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onError: (error: unknown) => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const [password, setPassword] = useState("");
  const resetPasswordStatus = useAsyncActionStatus({ successDurationMs: null });
  const passwordInvalid = password.length > 0 && !isValidAdminPassword(password);

  const submit = async (event: FormEvent, requestClose: () => void) => {
    event.preventDefault();
    if (!isValidAdminPassword(password) || resetPasswordStatus.pending) return;
    const succeeded = await resetPasswordStatus.run(async () => {
      try {
        await api(`${adminApiBasePath}/users/${encodeURIComponent(user.username)}/password`, {
          method: "POST",
          body: JSON.stringify({ password })
        });
        return true;
      } catch (error) {
        onError(error);
        return false;
      }
    });
    if (succeeded) requestClose();
  };

  return (
    <DialogFrame
      className="modal edit-modal"
      titleId={titleId}
      descriptionId={descriptionId}
      busy={resetPasswordStatus.pending}
      initialFocusRef={passwordInputRef}
      returnFocusRef={returnFocusRef}
      onClose={onClose}
    >
      {({ requestClose }) => (
        <form className="operation-modal" onSubmit={(event) => void submit(event, requestClose)}>
          <header>
            <div>
              <h2 id={titleId}>重置密码</h2>
              <p id={descriptionId}>
                为{roleLabels[user.role]}「{user.username}」设置新密码（{passwordPolicyHint}）。
              </p>
            </div>
            <button
              className="icon close pressable"
              type="button"
              title="关闭"
              disabled={resetPasswordStatus.pending}
              onClick={() => requestClose()}
            >
              <AdminIcon name="close-line" />
            </button>
          </header>
          <div className="operation-body">
            <label>
              新密码
              <PasswordInput
                inputRef={passwordInputRef}
                value={password}
                onChange={setPassword}
                placeholder={passwordPolicyHint}
                disabled={resetPasswordStatus.pending}
                maxLength={128}
                autoComplete="new-password"
                autoFocus
                ariaInvalid={passwordInvalid}
              />
              <FieldError message={passwordInvalid ? passwordPolicyHint : null} />
            </label>
          </div>
          <footer>
            <button
              type="button"
              disabled={resetPasswordStatus.pending}
              onClick={() => requestClose()}
            >
              取消
            </button>
            <AsyncActionButton
              className="button"
              type="submit"
              status={resetPasswordStatus.status}
              presentation={resetPasswordPresentation}
              disabled={resetPasswordStatus.pending || !isValidAdminPassword(password)}
            />
          </footer>
        </form>
      )}
    </DialogFrame>
  );
}
