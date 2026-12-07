import React, { useEffect, useRef, useState } from 'react';
import { Check, Code2, Copy, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Lightbox } from '@/components/ui/lightbox';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { address as formatAddress } from '@/lib/format';
import {
  buildEmbedCode,
  buildEmbedPreviewUrl,
  buildShareCopy,
  buildShareDisplayUrl,
  buildShareIntentUrl,
  buildShareUrl,
  copyShareCardToClipboard,
  renderShareCardPng,
  type MintShareData,
} from '@/lib/share';

function splitDisplayUrl(displayUrl: string): [string, string] {
  const lastSlash = displayUrl.lastIndexOf('/');
  if (lastSlash > 0 && displayUrl.length - lastSlash <= 18) {
    return [displayUrl.slice(0, lastSlash), displayUrl.slice(lastSlash)];
  }
  if (displayUrl.length > 22) {
    return [displayUrl.slice(0, -10), displayUrl.slice(-10)];
  }
  return [displayUrl, ''];
}

export interface ShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  data: MintShareData | null;
}

type CopyField = 'url' | 'post' | 'embed' | 'tx' | 'cid' | 'card';

const ShareModalContent: React.FC<{
  onClose: () => void;
  data: MintShareData;
}> = ({ onClose, data }) => {
  const [mode, setMode] = useState<'post' | 'embed'>('post');
  const [postText, setPostText] = useState(() => buildShareCopy(data));
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const [coverModalOpen, setCoverModalOpen] = useState(false);
  const cardBlobRef = useRef<Blob | null>(null);
  const cardPromiseRef = useRef<Promise<Blob> | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const { title, image, txHash, metadataCid } = data;

  useEffect(() => {
    let cancelled = false;
    cardBlobRef.current = null;

    const promise = renderShareCardPng(title, image);
    cardPromiseRef.current = promise;

    promise
      .then((blob) => {
        if (!cancelled) {
          cardBlobRef.current = blob;
        }
      })
      .catch((err) => {
        console.warn('Could not render share card:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [title, image]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const shareUrl = buildShareUrl(data.creator, data.title);
  const displayUrl = buildShareDisplayUrl(data.creator, data.title);
  const [linkHead, linkTail] = splitDisplayUrl(displayUrl);
  const coverSrc = data.image?.trim() || '/branding/mark.svg';
  const hasEmbed = Boolean(data.songId);
  const embedPreviewUrl = hasEmbed ? buildEmbedPreviewUrl(data.songId) : '';
  const embedCode = hasEmbed ? buildEmbedCode(data.songId, data.title) : '';

  const markCopied = (field: CopyField) => {
    setCopiedField(field);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedField((prev) => (prev === field ? null : prev));
      copyTimerRef.current = null;
    }, 2000);
  };

  const copyValue = async (
    value: string,
    field: Exclude<CopyField, 'card'>,
    label: string,
  ) => {
    try {
      await navigator.clipboard.writeText(value);
      markCopied(field);
      toast.success(`${label} copied`);
    } catch {
      toast.error(`Could not copy ${label.toLowerCase()}`);
    }
  };

  const getCardSource = (): Blob | Promise<Blob> => {
    if (cardBlobRef.current) return cardBlobRef.current;
    if (cardPromiseRef.current) return cardPromiseRef.current;
    const promise = renderShareCardPng(data.title, data.image);
    cardPromiseRef.current = promise;
    promise
      .then((blob) => {
        cardBlobRef.current = blob;
      })
      .catch(() => { });
    return promise;
  };

  const handleCopyCard = async () => {
    const copied = await copyShareCardToClipboard(getCardSource());
    if (copied) {
      markCopied('card');
      toast.success('Cover frame copied — paste (⌘V / Ctrl+V) in X');
    } else {
      toast.error('Could not copy cover frame');
    }
  };

  const handleCopyPost = () => {
    void copyValue(postText.trim(), 'post', 'Post');
  };

  const handleCopyEmbed = () => {
    if (!embedCode) return;
    void copyValue(embedCode, 'embed', 'Embed code');
  };

  const handlePostOnX = async () => {
    const intentUrl = buildShareIntentUrl(postText);
    const copied = await copyShareCardToClipboard(getCardSource());
    if (copied) {
      markCopied('card');
      toast.success('Cover frame copied — paste (⌘V / Ctrl+V) in X');
    }
    window.open(intentUrl, '_blank', 'noopener,noreferrer');
  };

  const modeSwitch = hasEmbed ? (
    <div className="share-mode-switch" role="tablist" aria-label="Share mode">
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'post'}
        className={`share-mode-btn${mode === 'post' ? ' active' : ''}`}
        onClick={() => setMode('post')}
      >
        POST
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'embed'}
        className={`share-mode-btn${mode === 'embed' ? ' active' : ''}`}
        onClick={() => setMode('embed')}
      >
        <Code2 size={11} aria-hidden="true" />
        <span>EMBED</span>
      </button>
    </div>
  ) : undefined;

  return (
    <>
      <Modal
        isOpen
        onClose={onClose}
        title={data.justPublished ? 'TRACK PUBLISHED' : 'SHARE TRACK'}
        headerMeta={modeSwitch}
        size={mode === 'embed' ? 'md' : 'sm'}
      >
        <div className="publish-content">
          {mode === 'post' ? (
            <>
              <div className="publish-specs">
                <div className="publish-spec-row">
                  <span className="publish-label">TRACK</span>
                  <Tooltip title={data.title} className="publish-val-wrap">
                    <span className="publish-val highlight-green">{data.title}</span>
                  </Tooltip>
                </div>

                <div className="publish-spec-row">
                  <span className="publish-label">LINK</span>
                  <Tooltip
                    title="Copy Track Link"
                    description={shareUrl}
                    className="publish-val-wrap share-spec-copy-wrap"
                  >
                    <button
                      type="button"
                      className="creator-card-wallet-copy-pill share-spec-copy-btn"
                      onClick={() => void copyValue(shareUrl, 'url', 'Track link')}
                      aria-label={`Copy track link ${displayUrl}`}
                    >
                      <span className="share-spec-copy-text">
                        <span className="share-spec-copy-head">{linkHead}</span>
                        {linkTail}
                      </span>
                      {copiedField === 'url' ? <Check size={11} /> : <Copy size={11} />}
                    </button>
                  </Tooltip>
                </div>

                {txHash && (
                  <div className="publish-spec-row">
                    <span className="publish-label">MINT TX</span>
                    <Tooltip
                      title="Copy Mint Transaction"
                      description={txHash}
                      className="publish-val-wrap share-spec-copy-wrap"
                    >
                      <button
                        type="button"
                        className="creator-card-wallet-copy-pill share-spec-copy-btn"
                        onClick={() => void copyValue(txHash, 'tx', 'Transaction hash')}
                        aria-label="Copy transaction hash"
                      >
                        <span className="share-spec-copy-text">
                          {formatAddress(txHash, txHash)}
                        </span>
                        {copiedField === 'tx' ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </Tooltip>
                  </div>
                )}

                {metadataCid && (
                  <div className="publish-spec-row">
                    <span className="publish-label">METADATA CID</span>
                    <Tooltip
                      title="Copy Metadata CID"
                      description={metadataCid}
                      className="publish-val-wrap share-spec-copy-wrap"
                    >
                      <button
                        type="button"
                        className="creator-card-wallet-copy-pill share-spec-copy-btn"
                        onClick={() => void copyValue(metadataCid, 'cid', 'Metadata CID')}
                        aria-label="Copy metadata CID"
                      >
                        <span className="share-spec-copy-text">
                          {formatAddress(metadataCid, metadataCid)}
                        </span>
                        {copiedField === 'cid' ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </Tooltip>
                  </div>
                )}
              </div>

              <div className="cyber-input-wrap share-compose-wrap">
                <div className="share-compose-header">
                  <span className="cyber-input-label">X POST</span>
                  <span className="share-compose-char-count">{postText.length}/280</span>
                </div>

                <div className="share-compose-body">
                  <div className="share-native-frame">
                    <Tooltip
                      title="Expand Cover Art"
                      description="Click to view full-size cover art"
                      className="share-card-preview-tooltip"
                    >
                      <button
                        type="button"
                        className="share-native-frame-art"
                        onClick={() => setCoverModalOpen(true)}
                        aria-label="Expand cover art"
                      >
                        <img src={coverSrc} alt={data.title} className="share-native-frame-img" />
                      </button>
                    </Tooltip>
                    <Tooltip
                      title="Copy Cover Frame"
                      description="Copy image to paste (⌘V / Ctrl+V) in X"
                      className="share-native-frame-copy-wrap"
                    >
                      <button
                        type="button"
                        className={`share-native-frame-copy-btn${copiedField === 'card' ? ' copied' : ''}`}
                        onClick={() => void handleCopyCard()}
                        aria-label="Copy cover frame"
                      >
                        {copiedField === 'card' ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </Tooltip>
                  </div>

                  <textarea
                    className="cyber-input-field share-compose-textarea"
                    rows={5}
                    maxLength={280}
                    value={postText}
                    onChange={(e) => setPostText(e.target.value)}
                    aria-label="X post text"
                  />
                </div>
              </div>

              <div className="publish-actions">
                <Button variant="secondary" size="sm" onClick={handleCopyPost}>
                  {copiedField === 'post' ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedField === 'post' ? 'COPIED' : 'COPY POST'}</span>
                </Button>
                <Button variant="primary" size="sm" onClick={() => void handlePostOnX()}>
                  <ExternalLink size={12} />
                  <span>POST ON X</span>
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="share-embed-preview">
                <iframe
                  src={embedPreviewUrl}
                  width="100%"
                  height={152}
                  allow="autoplay; encrypted-media"
                  sandbox="allow-scripts allow-popups"
                  loading="lazy"
                  title={`${data.title || 'Track'} — Rawchunks`}
                  className="share-embed-frame"
                />
              </div>

              <div className="cyber-input-wrap share-compose-wrap">
                <div className="share-compose-header">
                  <span className="cyber-input-label">EMBED CODE</span>
                  <span className="share-compose-char-count">152PX</span>
                </div>
                <textarea
                  readOnly
                  rows={4}
                  value={embedCode}
                  className="cyber-input-field share-embed-code"
                  aria-label="Embed HTML code"
                  onClick={(e) => e.currentTarget.select()}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>

              <div className="publish-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void copyValue(shareUrl, 'url', 'Track link')}
                >
                  {copiedField === 'url' ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedField === 'url' ? 'COPIED' : 'COPY LINK'}</span>
                </Button>
                <Button variant="primary" size="sm" onClick={handleCopyEmbed}>
                  {copiedField === 'embed' ? <Check size={12} /> : <Code2 size={12} />}
                  <span>{copiedField === 'embed' ? 'COPIED' : 'COPY EMBED'}</span>
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <Lightbox
        isOpen={coverModalOpen}
        onClose={() => setCoverModalOpen(false)}
        src={coverSrc}
        alt={data.title || 'Cover art'}
        title={data.title.trim() || 'COVER ART'}
      />
    </>
  );
};

export const ShareModal: React.FC<ShareModalProps> = ({ isOpen, onClose, data }) => {
  if (!isOpen || !data) return null;
  const sessionKey = `${data.songId}:${data.creator}:${data.title}:${data.image ?? ''}`;
  return <ShareModalContent key={sessionKey} onClose={onClose} data={data} />;
};

export default ShareModal;
