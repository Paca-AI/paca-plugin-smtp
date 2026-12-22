import { type APIRequestContext, expect, test } from "@playwright/test";
import {
	API_URL,
	addProjectMember,
	authRequest,
	BASE_URL,
	cleanupProjectsByPrefix,
	cleanupUsersByPrefix,
	createProject,
	createUserWithPassword,
	newRunId,
	projectRoleIdByName,
	RESTRICTED_PASSWORD,
	signIn,
} from "../../tests/helpers/e2e-api";
import { createTask, pluginUrl } from "../../tests/helpers/plugin";

const PLUGIN_ID = "com.paca.smtp";
const PREFIX = "E2E_SMTP_";
const RUN_ID = newRunId();
const MAILPIT = "http://127.0.0.1:9446/api/v1";
const CONFIG_URL = pluginUrl(PLUGIN_ID, "/admin/config");
const PREFERENCES_URL = pluginUrl(PLUGIN_ID, "/me/preferences");
const ASSIGNED = "notification.assigned";
const SMTP_PASSWORD = "e2e-smtp-password";

const CONFIG = {
	host: "smtp.e2e.test",
	port: 1025,
	username: "paca",
	password: SMTP_PASSWORD,
	from_address: "paca@e2e.test",
	from_name: "Paca E2E",
	use_tls: false,
	enabled_events: [ASSIGNED],
};

interface Mail {
	ID: string;
	Subject: string;
	To: Array<{ Address: string }>;
}

async function mailTo(
	request: APIRequestContext,
	address: string,
): Promise<Mail[]> {
	const response = await request.get(`${MAILPIT}/messages?limit=200`);
	const { messages } = (await response.json()) as { messages: Mail[] };
	return messages.filter((mail) => mail.To.some((t) => t.Address === address));
}

async function waitForMail(
	request: APIRequestContext,
	address: string,
	count = 1,
): Promise<Mail[]> {
	await expect
		.poll(async () => (await mailTo(request, address)).length, {
			timeout: 30_000,
		})
		.toBe(count);
	return mailTo(request, address);
}

async function saveConfig(request: APIRequestContext) {
	await authRequest(request);
	const saved = await request.patch(CONFIG_URL, { data: CONFIG });
	expect(saved.status(), await saved.text()).toBe(200);
}

test.describe("SMTP plugin", () => {
	test.afterAll(async ({ request }) => {
		await cleanupProjectsByPrefix(request, PREFIX);
		await cleanupUsersByPrefix(request, PREFIX);
	});

	test("an admin configures the server and sends a test email", async ({
		page,
		request,
	}) => {
		await signIn(page);
		await page.goto(`${BASE_URL}/admin/plugins/${PLUGIN_ID}/smtp`);
		await page.getByPlaceholder("smtp.example.com").fill(CONFIG.host);
		await page.getByPlaceholder("587").fill(String(CONFIG.port));
		await page.getByPlaceholder("smtp username").fill(CONFIG.username);
		await page.locator('input[type="password"]').fill(SMTP_PASSWORD);
		await page.getByPlaceholder("noreply@example.com").fill("paca@e2e.test");
		// STARTTLS, which the server offers, not TLS on connect.
		await page.getByRole("checkbox", { name: /Use TLS on connect/ }).uncheck();
		const saved = page.waitForResponse(
			(r) => r.url() === CONFIG_URL && r.request().method() === "PATCH",
		);
		await page.getByRole("button", { name: "Save settings" }).click();
		expect((await saved).status()).toBe(200);

		// The password is write only.
		await page.reload();
		await expect(
			page.getByText("Password (leave blank to keep the current one)"),
		).toBeVisible();
		const config = await page.request.get(CONFIG_URL);
		expect(await config.text()).not.toContain(SMTP_PASSWORD);

		const to = `test-${RUN_ID}@e2e.test`;
		await page.getByPlaceholder("you@example.com").fill(to);
		await page.getByRole("button", { name: "Send test" }).click();
		await expect(
			page.getByText("Test email sent — check the inbox."),
		).toBeVisible();
		await waitForMail(request, to);
	});

	test("rejects incomplete settings and reports a server it cannot use", async ({
		request,
	}) => {
		await saveConfig(request);
		for (const data of [
			{ ...CONFIG, host: "" },
			{ ...CONFIG, port: 0 },
			{ ...CONFIG, from_address: "" },
		]) {
			const rejected = await request.patch(CONFIG_URL, { data });
			expect(rejected.status()).toBe(400);
		}
		// An internal address is refused by the host's outbound guard.
		await request.patch(CONFIG_URL, {
			data: { ...CONFIG, host: "postgres", port: 5432 },
		});
		const sent = await request.post(pluginUrl(PLUGIN_ID, "/admin/test-email"), {
			data: { to: "nobody@e2e.test" },
		});
		expect(sent.status()).toBe(502);
		await saveConfig(request);
	});

	test("a new account gets a welcome email whose link sets its password", async ({
		page,
		request,
	}) => {
		await saveConfig(request);
		const username = `${PREFIX}invited_${RUN_ID}`;
		const email = `invited-${RUN_ID}@e2e.test`.toLowerCase();
		const created = await request.post(`${API_URL}/admin/users`, {
			data: {
				username,
				full_name: "Invited Person",
				password: "TempPassword123!",
				email,
			},
		});
		expect(created.ok(), await created.text()).toBeTruthy();

		const [mail] = await waitForMail(request, email);
		const body = await (
			await request.get(`${MAILPIT}/message/${mail.ID}`)
		).json();
		const link = /(\/set-password\?token=[^\s"<>)\]]+)/.exec(body.Text)?.[1];
		expect(link, body.Text).toBeTruthy();

		await page.goto(`${BASE_URL}${link}`);
		await page
			.getByLabel("New password", { exact: true })
			.fill(RESTRICTED_PASSWORD);
		await page
			.getByLabel("Confirm password", { exact: true })
			.fill(RESTRICTED_PASSWORD);
		await page.locator('button[type="submit"]').click();
		await expect(page.getByRole("link", { name: /log ?in/i })).toBeVisible();
		await signIn(page, username, RESTRICTED_PASSWORD);
	});

	test("assignment emails follow the recipient's own preference", async ({
		page,
		request,
		playwright,
	}) => {
		await saveConfig(request);
		const projectId = await createProject(request, `${PREFIX}assign_${RUN_ID}`);
		const username = `${PREFIX}assignee_${RUN_ID}`;
		const email = `assignee-${RUN_ID}@e2e.test`.toLowerCase();
		const userId = await createUserWithPassword(request, playwright, {
			username,
			fullName: "Assigned Person",
		});
		const updated = await request.patch(`${API_URL}/admin/users/${userId}`, {
			data: { email },
		});
		expect(updated.ok(), await updated.text()).toBeTruthy();
		const memberId = await addProjectMember(request, projectId, userId, [
			await projectRoleIdByName(request, projectId, "Editor"),
		]);

		const assign = async (title: string) => {
			const task = await createTask(request, projectId, title);
			const assigned = await request.patch(
				`${API_URL}/projects/${projectId}/tasks/${task.id}`,
				{ data: { assignee_ids: [memberId] } },
			);
			expect(assigned.ok(), await assigned.text()).toBeTruthy();
		};

		await assign(`${PREFIX}first`);
		const [mail] = await waitForMail(request, email);
		expect(mail.Subject).toContain(`${PREFIX}first`);

		// The assignee opts out on their own preferences page.
		await signIn(page, username, RESTRICTED_PASSWORD);
		await page.goto(`${BASE_URL}/account/preferences`);
		const card = page.getByText("Email notifications", { exact: true });
		await expect(card).toBeVisible();
		const toggle = page.getByRole("checkbox", { name: /assigned/i });
		await expect(toggle).toBeChecked();
		const saved = page.waitForResponse(
			(r) => r.url() === PREFERENCES_URL && r.request().method() === "PATCH",
		);
		await toggle.click();
		expect((await saved).status()).toBe(204);

		await assign(`${PREFIX}second`);
		// A later email proves the muted one would have arrived by now.
		const control = `control-${RUN_ID}@e2e.test`;
		await request.post(pluginUrl(PLUGIN_ID, "/admin/test-email"), {
			data: { to: control },
		});
		await waitForMail(request, control);
		await page.waitForTimeout(3_000);
		expect(await mailTo(request, email)).toHaveLength(1);
	});

	test("only settings administrators reach the server settings", async ({
		page,
		request,
		playwright,
	}) => {
		await authRequest(request);
		const username = `${PREFIX}plain_${RUN_ID}`;
		await createUserWithPassword(request, playwright, {
			username,
			fullName: "Plain Person",
		});
		await signIn(page, username, RESTRICTED_PASSWORD);
		expect((await page.request.get(CONFIG_URL)).status()).toBe(403);
		const changed = await page.request.patch(CONFIG_URL, { data: CONFIG });
		expect(changed.status()).toBe(403);
	});
});
