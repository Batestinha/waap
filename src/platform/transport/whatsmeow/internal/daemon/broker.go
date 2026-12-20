package daemon

import (
	"sync"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const (
	brokerSubscriberBuffer = 64
	brokerBacklogCapacity  = 4000
)

type Broker struct {
	mu          sync.Mutex
	nextID      uint64
	subscribers map[uint64]chan rpc.Event
	backlog     []rpc.Event
}

func NewBroker() *Broker {
	return &Broker{subscribers: map[uint64]chan rpc.Event{}}
}

func (b *Broker) Subscribe() (uint64, <-chan rpc.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextID++
	id := b.nextID
	ch := make(chan rpc.Event, brokerSubscriberBuffer+len(b.backlog))
	for _, event := range b.backlog {
		ch <- event
	}
	b.backlog = nil
	b.subscribers[id] = ch
	return id, ch
}

func (b *Broker) Unsubscribe(id uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	ch, ok := b.subscribers[id]
	if !ok {
		return
	}
	delete(b.subscribers, id)
	close(ch)
}

func (b *Broker) Publish(event rpc.Event) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	accepted := false
	for id, ch := range b.subscribers {
		select {
		case ch <- event:
			accepted = true
		default:
			if event.Type == "chat_presence" {
				continue
			}
			delete(b.subscribers, id)
			close(ch)
		}
	}
	if accepted {
		return true
	}
	if event.Type == "chat_presence" || len(b.backlog) >= brokerBacklogCapacity {
		return false
	}
	b.backlog = append(b.backlog, event)
	return true
}
