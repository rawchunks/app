// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Song } from '@/lib/schema';

const checkMock = vi.hoisted(() => ({
  check: null as any,
  isChecking: false,
  isEnabled: false,
  defaultCredits: 2 as number | null,
  run: vi.fn(),
}));

vi.mock('@/hooks/use-check', () => ({
  useCheck: () => checkMock,
  checkBadgeVariant: () => 'primary',
  checkStatusLabel: () => 'CLEAR',
}));

vi.mock('@/components/auth/network', () => ({
  NetworkSelector: ({ className }: { className?: string }) => (
    <button type="button" data-testid="network-selector" className={className}>
      Base Sepolia
    </button>
  ),
  NetworkGlyph: ({ name }: { name?: string }) => (
    <span data-testid="network-glyph" data-network-name={name ?? ''} aria-hidden="true" />
  ),
}));

vi.mock('@/components/songs/check', () => ({
  Report: () => null,
}));

vi.mock('@/components/songs/creator', () => ({
  resolveNetworkName: (network?: string | null) =>
    network === 'eip155:84532' ? 'Base Sepolia' : network === 'eip155:8453' ? 'Base' : '',
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { PublishModal } from '@/components/songs/publish';

function makeDraft(overrides: Partial<Song> = {}): Song {
  return {
    id: 'draft-1',
    title: 'Midnight Signal',
    creator: '0x1111111111111111111111111111111111111111',
    public: false,
    tags: ['Electronic'],
    instruments: ['808 bass'],
    licenses: null,
    stream_price: null,
    license_price: null,
    url: 'https://cdn.example/draft.wav',
    ...overrides,
  };
}

describe('PublishModal Financials & Validation', () => {
  beforeEach(() => {
    localStorage.clear();
    checkMock.check = null;
    checkMock.isChecking = false;
    checkMock.isEnabled = false;
    checkMock.defaultCredits = 2;
    checkMock.run.mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('pre-populates exact Studio defaults on a NULL-priced original draft and submits them unchanged', async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    const draft = makeDraft();

    render(
      <PublishModal
        isOpen
        onClose={onClose}
        song={draft}
        activeAddress={draft.creator}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByText('FINANCIALS')).toBeTruthy();
    expect(screen.getByText('RATES')).toBeTruthy();

    const stream = screen.getByLabelText('STREAM ($/M)') as HTMLInputElement;
    const license = screen.getByLabelText('LICENSE ($)') as HTMLInputElement;
    const licenses = screen.getByLabelText('LICENSES') as HTMLInputElement;

    expect(stream.value).toBe('0.01');
    expect(license.value).toBe('5');
    expect(licenses.value).toBe('20');
    expect(stream.disabled).toBe(false);
    expect(license.disabled).toBe(false);
    expect(licenses.disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'CONFIRM & PUBLISH' }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(draft, {
        stream_price: 0.01,
        license_price: 5,
        licenses: 20,
      });
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it('submits custom edited pricing values on an original draft', async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    const draft = makeDraft();

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={draft}
        activeAddress={draft.creator}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.change(screen.getByLabelText('STREAM ($/M)'), { target: { value: '0.05' } });
    fireEvent.change(screen.getByLabelText('LICENSE ($)'), { target: { value: '12.5' } });
    fireEvent.change(screen.getByLabelText('LICENSES'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'CONFIRM & PUBLISH' }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(draft, {
        stream_price: 0.05,
        license_price: 12.5,
        licenses: 0,
      });
    });
  });

  it('renders stream-only input for remixes and submits zero license price and count', async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    const remix = makeDraft({ id: 'remix-1', is_remix: true, source: 'parent-1' });

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={remix}
        activeAddress={remix.creator}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByText('REMIX')).toBeTruthy();
    expect(screen.getByLabelText('STREAM ($/M)')).toBeTruthy();
    expect(screen.queryByLabelText('LICENSE ($)')).toBeNull();
    expect(screen.queryByLabelText('LICENSES')).toBeNull();

    fireEvent.change(screen.getByLabelText('STREAM ($/M)'), { target: { value: '0.03' } });
    fireEvent.click(screen.getByRole('button', { name: 'PUBLISH REMIX' }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(remix, {
        stream_price: 0.03,
        license_price: 0,
        licenses: 0,
      });
    });
  });

  it('validates on blur and blocks CONFIRM & PUBLISH and PUBLISH ANYWAY when invalid', async () => {
    checkMock.isEnabled = true;
    const onConfirm = vi.fn().mockResolvedValue(true);
    const draft = makeDraft();

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={draft}
        activeAddress={draft.creator}
        onConfirm={onConfirm}
      />,
    );

    const stream = screen.getByLabelText('STREAM ($/M)') as HTMLInputElement;
    const license = screen.getByLabelText('LICENSE ($)') as HTMLInputElement;
    const licenses = screen.getByLabelText('LICENSES') as HTMLInputElement;

    // Blur validation on stream < 0.01
    fireEvent.change(stream, { target: { value: '0' } });
    fireEvent.blur(stream);
    expect(stream.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('$0.01');

    // Submit blocked before showing similarity warning
    fireEvent.click(screen.getByRole('button', { name: 'CONFIRM & PUBLISH' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'PUBLISH ANYWAY' })).toBeNull();
    expect(document.activeElement).toBe(stream);

    // Fix stream -> live clears error; trigger unchecked confirmation prompt
    fireEvent.change(stream, { target: { value: '0.02' } });
    expect(stream.getAttribute('aria-invalid')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'CONFIRM & PUBLISH' }));
    expect(screen.getByRole('button', { name: 'PUBLISH ANYWAY' })).toBeTruthy();

    // Break LICENSE ($) and LICENSES after unchecked warning appeared -> PUBLISH ANYWAY must still block
    fireEvent.change(license, { target: { value: '0.5' } });
    fireEvent.change(licenses, { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'PUBLISH ANYWAY' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(license.getAttribute('aria-invalid')).toBe('true');
    expect(licenses.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(license);

    // Fix both -> PUBLISH ANYWAY succeeds
    fireEvent.change(license, { target: { value: '8' } });
    fireEvent.change(licenses, { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'PUBLISH ANYWAY' }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(draft, {
        stream_price: 0.02,
        license_price: 8,
        licenses: 15,
      });
    });
  });

  it('locks pricing and network from localStorage pending mint for tab-close recovery', async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    const draft = makeDraft({ id: 'recover-1' });
    localStorage.setItem(
      'mint:recover-1',
      JSON.stringify({
        network: 'eip155:84532',
        cid: 'bafy-pending',
        after: '4',
        submitted: true,
        hash: '0xdeadbeef',
        pricing: { stream_price: 0.04, license_price: 9, licenses: 25 },
      }),
    );

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={draft}
        activeAddress={draft.creator}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByText('LOCKED')).toBeTruthy();
    expect(screen.queryByTestId('network-selector')).toBeNull();
    expect(screen.getByText('Base Sepolia')).toBeTruthy();

    const stream = screen.getByLabelText('STREAM ($/M)') as HTMLInputElement;
    const license = screen.getByLabelText('LICENSE ($)') as HTMLInputElement;
    const licenses = screen.getByLabelText('LICENSES') as HTMLInputElement;

    expect(stream.value).toBe('0.04');
    expect(license.value).toBe('9');
    expect(licenses.value).toBe('25');
    expect(stream.disabled).toBe(true);
    expect(license.disabled).toBe(true);
    expect(licenses.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'CONFIRM & PUBLISH' }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(draft, {
        stream_price: 0.04,
        license_price: 9,
        licenses: 25,
      });
    });
  });

  it('locks pricing on cross-mode second-network publish while keeping NetworkSelector active', () => {
    const crossMode = makeDraft({
      id: 'cross-1',
      metadata_cid: 'bafy-existing',
      stream_price: 0.02,
      license_price: 7,
      licenses: 12,
    });

    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={crossMode}
        activeAddress={crossMode.creator}
        onConfirm={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText('LOCKED')).toBeTruthy();
    expect(screen.getByTestId('network-selector')).toBeTruthy();
    expect((screen.getByLabelText('STREAM ($/M)') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('LICENSE ($)') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('LICENSES') as HTMLInputElement).disabled).toBe(true);
  });

  it('makes the modal non-dismissible while publish is pending', () => {
    const draft = makeDraft();
    render(
      <PublishModal
        isOpen
        onClose={vi.fn()}
        song={draft}
        activeAddress={draft.creator}
        onConfirm={vi.fn().mockResolvedValue(true)}
        pending
      />,
    );

    expect(screen.queryByLabelText('Close modal')).toBeNull();
    expect((screen.getByLabelText('STREAM ($/M)') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'PUBLISHING…' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
